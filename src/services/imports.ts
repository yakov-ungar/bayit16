import type { PoolClient } from 'pg';
import { pool, q, one, tx, Db } from '../lib/db.js';
import { Actor, audit, adminId } from '../lib/audit.js';
import { UserError } from '../lib/errors.js';
import { nameKey } from '../lib/text.js';
import { sha256 } from '../lib/passwords.js';
import { diffDays, monthStart, today as todayFn } from '../lib/clock.js';
import { parseTashlumetPdf, ImportFormatError, ParsedReport, PARSER_VERSION } from '../importer/tashlumet.js';
import { storeFile } from './files.js';
import { openCharges, recordPayment, cancelPayment, apartmentStatus, Method } from './ledger.js';

export interface Proposal {
  action: 'link' | 'new' | 'reverse' | 'skip' | 'replacement' | 'none';
  clear: boolean;
  paymentId?: number; canceledPaymentId?: number;
  allocations?: { chargeId: number; amount: number; description: string }[];
  credit?: number;
  reasons: string[];
  candidates?: { apartmentId: number; number: string; why: string }[];
  paymentCandidates?: { id: number; amount: number; payment_date: string; source: string }[];
}

// ------------------------------------------------------------------ upload & staging

export async function uploadReport(actor: Actor, file: { buffer: Buffer; originalName: string }) {
  if (file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new UserError('הקובץ אינו PDF. יש להעלות את דוח תשלומט המקורי בפורמט PDF.');
  const hash = sha256(file.buffer);
  const dup = await one(pool, 'SELECT id, created_at FROM import_batches WHERE file_sha256=$1', [hash]);
  if (dup) throw new UserError(`הקובץ הזה כבר הועלה (ייבוא מס' ${dup.id}). לא נוצר ייבוא כפול.`, 409);
  let parsed: ParsedReport | null = null;
  let error: string | null = null;
  try { parsed = await parseTashlumetPdf(new Uint8Array(file.buffer)); }
  catch (e) {
    if (e instanceof ImportFormatError) error = e.message;
    else error = 'קריאת הקובץ נכשלה. ייתכן שהקובץ פגום. אם הבעיה חוזרת יש לפנות למפתח עם הקובץ.';
  }
  return tx(async (c) => {
    const fileId = await storeFile(c, { buffer: file.buffer, originalName: file.originalName, mime: 'application/pdf', purpose: 'import', adminId: adminId(actor) });
    const b = await one<{ id: number }>(c, `INSERT INTO import_batches (provider, parser_version, file_id, file_sha256, status, period_from, period_to, summary, discrepancies, error, uploaded_by)
       VALUES ('tashlumet',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [PARSER_VERSION, fileId, hash, parsed ? 'staged' : 'error', parsed?.period?.from ?? null, parsed?.period?.to ?? null,
        JSON.stringify(parsed ? summaryOf(parsed) : {}), JSON.stringify(parsed?.discrepancies ?? []), error, adminId(actor)]);
    const batchId = b!.id;
    if (parsed) {
      for (const r of parsed.collections) {
        await q(c, `INSERT INTO import_rows (batch_id, row_key, section, page, line_y, payer_name, payer_norm, payment_date, date_inferred, end_date, amount, currency, amount_ils, fee,
            purpose, account_masked, is_canceled, is_returned, return_reason, cells, warnings)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
          [batchId, r.rowKey, r.section, r.page, r.y, r.payerName, nameKey(r.payerName), r.paymentDate, r.dateInferred, r.endDate, r.amount, r.currency, r.amountIls, r.fee,
            r.purpose, r.accountMasked, r.isCanceled, r.isReturned, r.returnReason, JSON.stringify(r.cells), JSON.stringify(r.warnings)]);
      }
      for (const l of parsed.settlement?.lines ?? []) {
        await q(c, `INSERT INTO import_settlement_lines (batch_id, row_key, line_date, description, kind, amount, currency, amount_ils) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [batchId, l.rowKey, l.date, l.description, l.kind, l.amount, l.currency, l.amountIls]);
      }
      // overlapping reports
      if (parsed.period) {
        const ov = await q(c, `SELECT id FROM import_batches WHERE id<>$1 AND status<>'error' AND provider='tashlumet' AND period_from <= $3 AND period_to >= $2`, [batchId, parsed.period.from, parsed.period.to]);
        if (ov.length) {
          const d = [...parsed.discrepancies, { code: 'overlap', severity: 'warning', message: `תקופת הדוח חופפת לייבוא ${ov.map((o) => '#' + o.id).join(', ')}. שורות זהות סומנו לבדיקת כפילות.` }];
          await q(c, 'UPDATE import_batches SET discrepancies=$2 WHERE id=$1', [batchId, JSON.stringify(d)]);
        }
      }
    }
    await audit(c, actor, 'import.upload', 'import', batchId, { sha256: hash, error, rows: parsed?.collections.length ?? 0 });
    if (parsed) await refreshProposals(c, batchId);
    return batchId;
  });
}

function summaryOf(p: ParsedReport) {
  return {
    pages: p.pages, subject: p.subject, period: p.period,
    candidates: p.collections.length,
    bank: p.sections.bank, credit: p.sections.credit,
    grossPrinted: p.grandTotal.printed, grossComputed: p.grandTotal.computed,
    settlement: p.settlement ? { period: p.settlement.period, gross: p.settlement.gross, deductions: p.settlement.deductions, netPrinted: p.settlement.printedNet, netComputed: p.settlement.computedNet } : null,
    cardFeesInfo: p.cardFeesInfo,
  };
}

// ------------------------------------------------------------------ matching

async function matchApartment(db: Db, payer: string, payDate: string | null) {
  const key = nameKey(payer);
  const reasons: string[] = [];
  if (!key) return { kind: 'unmatched' as const, apartmentId: null, evidence: ['חסר שם משלם'], candidates: [] };
  const alias = await one(db, `SELECT pa.apartment_id, pa.alias, a.number FROM payer_aliases pa JOIN apartments a ON a.id=pa.apartment_id WHERE pa.alias_norm=$1 AND pa.removed_at IS NULL`, [key]);
  if (alias) return { kind: 'clear' as const, apartmentId: alias.apartment_id, evidence: [`שם משלם מאושר "${alias.alias}" ← דירה ${alias.number}`], candidates: [] };
  // Learned from history: this exact payer name was already approved for an apartment in an earlier report row.
  const past = await q(db, `SELECT ir.apartment_id, a.number, max(ir.batch_id) AS batch_id FROM import_rows ir JOIN apartments a ON a.id=ir.apartment_id
      WHERE ir.payer_norm=$1 AND ir.status IN ('posted','linked') AND a.archived_at IS NULL GROUP BY ir.apartment_id, a.number`, [key]);
  if (past.length === 1) return { kind: 'clear' as const, apartmentId: past[0].apartment_id, evidence: [`השם אושר בעבר עבור דירה ${past[0].number} (ייבוא #${past[0].batch_id})`], candidates: [] };
  if (past.length > 1) reasons.push(`השם אושר בעבר עבור כמה דירות (${past.map((x) => x.number).join(', ')})`);
  const residents = await q(db, `SELECT r.full_name, r.apartment_id, a.number, r.occupancy_start, r.occupancy_end FROM residents r JOIN apartments a ON a.id=r.apartment_id WHERE a.archived_at IS NULL`);
  const exact = residents.filter((r) => nameKey(r.full_name) === key);
  const exactApts = [...new Set(exact.map((r) => r.apartment_id))];
  if (exactApts.length === 1) {
    const r = exact[0];
    const inRange = !payDate || (r.occupancy_start <= payDate && (!r.occupancy_end || r.occupancy_end >= payDate));
    if (inRange) return { kind: 'clear' as const, apartmentId: r.apartment_id, evidence: [`שם זהה לדייר רשום "${r.full_name}" בדירה ${r.number}`], candidates: [] };
    reasons.push(`השם תואם לדייר "${r.full_name}" שלא גר בדירה ${r.number} בתאריך התשלום`);
  }
  const words = key.split(' ');
  const apts = await q(db, `SELECT id, number, family_name FROM apartments WHERE archived_at IS NULL`);
  const partial = new Map<number, string>();
  for (const a of apts) if (words.includes(nameKey(a.family_name)) && nameKey(a.family_name)) partial.set(a.id, `שם משפחה "${a.family_name}" בלבד`);
  for (const r of residents) {
    const rw = nameKey(r.full_name).split(' ');
    const shared = rw.filter((w) => words.includes(w));
    if (shared.length && !partial.has(r.apartment_id)) partial.set(r.apartment_id, `חלק מהשם תואם לדייר "${r.full_name}"`);
  }
  for (const id of exactApts) partial.set(id, 'שם זהה לדייר רשום (במספר דירות)');
  for (const x of past) partial.set(x.apartment_id, `השם אושר בעבר עבור דירה ${x.number}`);
  const candidates = [...partial.entries()].map(([id, why]) => ({ apartmentId: id, number: apts.find((a) => a.id === id)?.number ?? '?', why }));
  if (candidates.length) return { kind: 'ambiguous' as const, apartmentId: null, evidence: [...reasons, 'התאמה חלקית אינה מספיקה – נדרש אישור ידני'], candidates };
  return { kind: 'unmatched' as const, apartmentId: null, evidence: [...reasons, 'לא נמצא דייר או שם משלם מאושר'], candidates: [] };
}

/** What a report row most likely corresponds to. Only fully certain proposals are "clear" (eligible for bulk). */
export async function proposeForRow(db: Db, row: any): Promise<{ kind: string; apartmentId: number | null; evidence: string[]; proposal: Proposal }> {
  const m = await matchApartment(db, row.payer_name, row.payment_date);
  const reasons: string[] = [...m.evidence];
  const proposal: Proposal = { action: 'none', clear: false, reasons, candidates: m.candidates };
  if (row.is_canceled || row.is_returned) {
    reasons.push(row.is_returned ? `החזרה בדוח${row.return_reason ? ': ' + row.return_reason : ''}` : 'העסקה מסומנת כמבוטלת בדוח');
    proposal.action = 'skip';
    if (m.apartmentId) {
      const orig = await q(db, `SELECT p.id, p.amount, p.payment_date, p.source FROM payments p WHERE p.apartment_id=$1 AND p.status='active' AND p.amount=$2
          AND abs(p.payment_date - $3::date) <= 45 ORDER BY abs(p.payment_date - $3::date) LIMIT 5`, [m.apartmentId, row.amount_ils, row.payment_date]);
      if (orig.length) { proposal.action = 'reverse'; proposal.paymentCandidates = orig; reasons.push('נמצא תשלום קודם שעשוי להתבטל – נדרשת בחירה ידנית'); }
    }
    return { kind: m.kind, apartmentId: m.apartmentId, evidence: m.evidence, proposal };
  }
  const layoutDoubt = (row.warnings || []).filter((w: string) => w.startsWith('ערך לא מזוהה'));
  if (layoutDoubt.length) reasons.push(...layoutDoubt, 'יש לבדוק את השורה מול הדוח המקורי');
  if (row.currency && row.currency !== 'ILS') reasons.push('מטבע שאינו ש"ח');
  if (!row.amount_ils || row.amount_ils <= 0) { reasons.push('סכום לא תקין'); return { kind: m.kind, apartmentId: m.apartmentId, evidence: m.evidence, proposal }; }
  if (!row.payment_date) { reasons.push('חסר תאריך תשלום'); return { kind: m.kind, apartmentId: m.apartmentId, evidence: m.evidence, proposal }; }
  if (row.collision_row_ids?.length) reasons.push(`שורה זהה קיימת בייבוא אחר (שורות ${row.collision_row_ids.join(', ')}) – לבדוק כפילות`);
  if (!m.apartmentId) return { kind: m.kind, apartmentId: null, evidence: m.evidence, proposal };

  // 1) existing payment (automatic or manual) for the same money
  const existing = await q(db, `SELECT p.id, p.amount, p.payment_date, p.source FROM payments p
      WHERE p.apartment_id=$1 AND p.status='active' AND p.amount=$2 AND abs(p.payment_date - $3::date) <= 20
      AND NOT EXISTS (SELECT 1 FROM import_rows ir WHERE ir.payment_id=p.id AND ir.status IN ('linked','posted'))
      ORDER BY abs(p.payment_date - $3::date), p.id`, [m.apartmentId, row.amount_ils, row.payment_date]);
  if (existing.length) {
    proposal.action = 'link'; proposal.paymentId = existing[0].id; proposal.paymentCandidates = existing;
    reasons.push(`קיים תשלום רשום #${existing[0].id} (${existing[0].source === 'automatic' ? 'אוטומטי' : 'ידני'}) באותו סכום ובתאריך קרוב – קישור בלבד, ללא הכנסה או קבלה נוספת`);
    if (existing.length > 1) reasons.push('יותר מתשלום מתאים אחד – לבחור ידנית');
    proposal.clear = m.kind === 'clear' && existing.length === 1 && !row.collision_row_ids?.length && (!row.currency || row.currency === 'ILS') && !layoutDoubt.length;
    return { kind: m.kind, apartmentId: m.apartmentId, evidence: m.evidence, proposal };
  }
  // 2) a payment Israel marked "לא שולם" – the report says the money did arrive
  const canceled = await one(db, `SELECT p.id FROM payments p WHERE p.apartment_id=$1 AND p.status='canceled' AND p.amount=$2 AND abs(p.payment_date - $3::date) <= 20
      AND NOT EXISTS (SELECT 1 FROM payments r WHERE r.replaces_payment_id=p.id AND r.status='active')`, [m.apartmentId, row.amount_ils, row.payment_date]);
  if (canceled) {
    proposal.action = 'replacement'; proposal.canceledPaymentId = canceled.id;
    reasons.push(`תשלום #${canceled.id} סומן "לא שולם", והדוח מראה שהכסף התקבל. אפשר לרשום תשלום חלופי מקושר – רק באישור מפורש.`);
  }
  // 3) genuinely new money: propose allocation to dues / scheduled plan only. Never guess special charges.
  const charges = await openCharges(db, m.apartmentId);
  const st = await apartmentStatus(db, m.apartmentId, row.payment_date > todayFn() ? todayFn() : row.payment_date);
  let left = row.amount_ils;
  const allocs: Proposal['allocations'] = [];
  const purpose = String(row.purpose || '');
  const explicit = charges.filter((c) => c.kind === 'special' && c.description.length > 3 && purpose.includes(c.description));
  if (explicit.length === 1) {
    const take = Math.min(left, explicit[0].open);
    allocs.push({ chargeId: explicit[0].id, amount: take, description: explicit[0].description }); left -= take;
    reasons.push(`תיאור החיוב בדוח מציין במפורש "${explicit[0].description}"`);
  } else {
    const periodMonth = monthStart(row.payment_date);
    const dues = charges.filter((c) => c.kind === 'dues' && !c.plan_id && c.period! <= periodMonth);
    for (const c of dues) { if (left <= 0) break; const take = Math.min(left, c.open); allocs.push({ chargeId: c.id, amount: take, description: c.description }); left -= take; }
    let planBudget = st.plan ? st.plan.overdue + st.plan.dueToday : 0;
    for (const c of charges.filter((x) => x.plan_id)) {
      if (left <= 0 || planBudget <= 0) break;
      const take = Math.min(left, c.open, planBudget); allocs.push({ chargeId: c.id, amount: take, description: `${c.description} (הסדר)` }); left -= take; planBudget -= take;
    }
    if (charges.some((c) => c.kind === 'special') && left > 0) reasons.push('יש לדירה חיוב מיוחד פתוח – לא משייכים אליו בלי תיאור מפורש או החלטה ידנית');
  }
  proposal.allocations = allocs; proposal.credit = left;
  if (proposal.action !== 'replacement') proposal.action = 'new';
  if (left > 0) reasons.push(`יתרה של ₪${(left / 100).toFixed(2)} לא שויכה – תישמר כזכות אלא אם תחליטו אחרת`);
  if (/^\d{3,}$/.test(purpose) || !purpose) reasons.push('אין תיאור חיוב בדוח');
  proposal.clear = proposal.action === 'new' && m.kind === 'clear' && left === 0 && allocs.length > 0 && !row.collision_row_ids?.length && (!row.currency || row.currency === 'ILS') && !layoutDoubt.length;
  if (proposal.clear) reasons.push('התאמה ברורה: הסכום מכסה בדיוק דמי ועד / תשלום הסדר פתוחים');
  return { kind: m.kind, apartmentId: m.apartmentId, evidence: m.evidence, proposal };
}

export async function refreshProposals(db: PoolClient | typeof pool, batchId?: number) {
  const rows = await q(db, `SELECT * FROM import_rows WHERE status IN ('staged','deferred') ${batchId ? 'AND batch_id=$1' : ''} ORDER BY id`, batchId ? [batchId] : []);
  for (const r of rows) {
    const col = await q(db, `SELECT o.id FROM import_rows o WHERE o.batch_id<>$1 AND o.section=$2 AND o.payer_norm=$3 AND o.payment_date IS NOT DISTINCT FROM $4 AND o.amount_ils IS NOT DISTINCT FROM $5 AND o.status<>'skipped'`,
      [r.batch_id, r.section, r.payer_norm, r.payment_date, r.amount_ils]);
    r.collision_row_ids = col.map((x) => x.id);
    const p = await proposeForRow(db, r);
    await q(db, `UPDATE import_rows SET apartment_id=$2, match_kind=$3, match_evidence=$4, proposal=$5, collision_row_ids=$6 WHERE id=$1`,
      [r.id, p.apartmentId, p.kind, JSON.stringify(p.evidence), JSON.stringify(p.proposal), r.collision_row_ids]);
  }
}

// ------------------------------------------------------------------ decisions

export type Decision =
  | { action: 'link'; paymentId: number; note?: string; remember?: boolean }
  | { action: 'new'; apartmentId: number; allocations: { chargeId: number; amount: number }[]; replacesPaymentId?: number | null; note?: string; remember?: boolean }
  | { action: 'reverse'; paymentId: number; note?: string }
  | { action: 'skip'; note: string }
  | { action: 'defer'; note?: string };

export async function decideRow(actor: Actor, rowId: number, d: Decision) {
  return tx(async (c) => {
    const row = await one(c, 'SELECT r.*, b.file_sha256, b.status AS batch_status FROM import_rows r JOIN import_batches b ON b.id=r.batch_id WHERE r.id=$1 FOR UPDATE OF r', [rowId]);
    if (!row) throw new UserError('השורה לא נמצאה', 404);
    if (!['staged', 'deferred'].includes(row.status)) throw new UserError('השורה כבר טופלה (ייתכן שמשתמש אחר אישר אותה במקביל).', 409);
    let status: string; let paymentId: number | null = null;
    if (d.action === 'link') {
      const p = await one(c, 'SELECT * FROM payments WHERE id=$1 FOR UPDATE', [d.paymentId]);
      if (!p || p.status !== 'active') throw new UserError('התשלום לקישור לא נמצא או בוטל');
      if (p.amount !== row.amount_ils) throw new UserError('סכום התשלום הקיים שונה מסכום השורה בדוח');
      const used = await one(c, `SELECT id FROM import_rows WHERE payment_id=$1 AND status IN ('linked','posted')`, [d.paymentId]);
      if (used) throw new UserError(`התשלום כבר מקושר לשורה אחרת (#${used.id})`, 409);
      status = 'linked'; paymentId = p.id;
    } else if (d.action === 'new') {
      if (row.is_canceled || row.is_returned) throw new UserError('לא ניתן לרשום תשלום משורה מבוטלת או מוחזרת');
      if (!row.amount_ils || !row.payment_date) throw new UserError('לשורה חסר סכום או תאריך');
      const res = await recordPayment(c, actor, {
        apartmentId: d.apartmentId, amount: row.amount_ils, paymentDate: row.payment_date,
        method: (row.section === 'bank' ? 'standing_order' : 'credit_card') as Method, source: 'import',
        externalKey: `import:${row.file_sha256.slice(0, 16)}:${row.row_key}`, payerName: row.payer_name,
        reference: `ייבוא #${row.batch_id} · ${row.row_key}`, note: d.note ?? null, allocations: d.allocations, replacesPaymentId: d.replacesPaymentId ?? null,
      });
      if (!res) throw new UserError('השורה כבר נרשמה כתשלום (הגנה מפני כפילות).', 409);
      status = 'posted'; paymentId = res.paymentId;
    } else if (d.action === 'reverse') {
      if (!row.is_canceled && !row.is_returned) throw new UserError('ביטול תשלום מתוך דוח אפשרי רק לשורת החזרה/ביטול');
      await cancelPayment(c, actor, d.paymentId, `החזרה/ביטול בדוח תשלומט (ייבוא #${row.batch_id}, ${row.row_key})${row.return_reason ? ': ' + row.return_reason : ''}`);
      status = 'reversed'; paymentId = d.paymentId;
    } else if (d.action === 'skip') {
      if (!d.note?.trim()) throw new UserError('יש לציין סיבה לדילוג');
      status = 'skipped';
    } else { status = 'deferred'; }
    // Learn from the decision: next time this payer name is recognised for the same apartment automatically.
    if ((d.action === 'link' || d.action === 'new') && d.remember) {
      const aptId = d.action === 'new' ? d.apartmentId : (await one(c, 'SELECT apartment_id FROM payments WHERE id=$1', [paymentId]))!.apartment_id;
      await rememberPayer(c, actor, aptId, row.payer_name, `נלמד מאישור שורה בייבוא #${row.batch_id}`);
    }
    await q(c, `UPDATE import_rows SET status=$2, payment_id=$3, decision_note=$4, decided_by=$5, decided_at=now(), apartment_id=COALESCE($6, apartment_id) WHERE id=$1`,
      [rowId, status, paymentId, (d as any).note ?? null, adminId(actor), d.action === 'new' ? d.apartmentId : null]);
    await audit(c, actor, `import.row.${d.action}`, 'import', row.batch_id, { rowId, rowKey: row.row_key, paymentId, decision: d });
    const left = await one(c, `SELECT count(*)::int n FROM import_rows WHERE batch_id=$1 AND status IN ('staged','deferred')`, [row.batch_id]);
    if (left!.n === 0) await q(c, `UPDATE import_batches SET status='completed', completed_at=now() WHERE id=$1 AND status='staged'`, [row.batch_id]);
    else await q(c, `UPDATE import_batches SET status='staged', completed_at=NULL WHERE id=$1 AND status='completed'`, [row.batch_id]);
    return { status, paymentId };
  });
}

/** Confirms only rows whose proposal is clear; each row in its own transaction (crash-safe, resumable). */
export async function bulkConfirmClear(actor: Actor, batchId: number) {
  const rows = await q(pool, `SELECT * FROM import_rows WHERE batch_id=$1 AND status='staged' AND match_kind='clear' AND (proposal->>'clear')::boolean
      AND NOT is_canceled AND NOT is_returned AND cardinality(collision_row_ids)=0 ORDER BY id`, [batchId]);
  let ok = 0; const failed: { rowId: number; error: string }[] = [];
  for (const r of rows) {
    const p: Proposal = r.proposal;
    try {
      if (p.action === 'link' && p.paymentId) await decideRow(actor, r.id, { action: 'link', paymentId: p.paymentId, note: 'אישור מרוכז' });
      else if (p.action === 'new') await decideRow(actor, r.id, { action: 'new', apartmentId: r.apartment_id, allocations: (p.allocations || []).map((a) => ({ chargeId: a.chargeId, amount: a.amount })), note: 'אישור מרוכז' });
      else continue;
      ok++;
    } catch (e: any) { failed.push({ rowId: r.id, error: e.message }); }
  }
  await refreshProposals(pool);
  return { ok, failed };
}

/** Saves a payer name for an apartment unless it is already known (as a resident or alias) – or belongs elsewhere. */
export async function rememberPayer(db: Db, actor: Actor, apartmentId: number, payerName: string | null, note: string): Promise<'saved' | 'known' | 'conflict' | 'empty'> {
  const norm = nameKey(payerName);
  if (!norm) return 'empty';
  const res = await q(db, `SELECT full_name FROM residents WHERE apartment_id=$1`, [apartmentId]);
  if (res.some((r) => nameKey(r.full_name) === norm)) return 'known';
  const ex = await one(db, 'SELECT apartment_id FROM payer_aliases WHERE alias_norm=$1 AND removed_at IS NULL', [norm]);
  if (ex) return ex.apartment_id === apartmentId ? 'known' : 'conflict';
  await q(db, 'INSERT INTO payer_aliases (apartment_id, alias, alias_norm, note, confirmed_by) VALUES ($1,$2,$3,$4,$5)', [apartmentId, String(payerName).trim(), norm, note, adminId(actor)]);
  await audit(db, actor, 'alias.add', 'apartment', apartmentId, { alias: payerName, learned: true });
  return 'saved';
}

export async function addAlias(actor: Actor, apartmentId: number, alias: string, note?: string) {
  const norm = nameKey(alias);
  if (!norm) throw new UserError('שם ריק');
  await tx(async (c) => {
    const ex = await one(c, 'SELECT apartment_id FROM payer_aliases WHERE alias_norm=$1 AND removed_at IS NULL', [norm]);
    if (ex && ex.apartment_id !== apartmentId) throw new UserError('השם כבר משויך לדירה אחרת. יש להסיר את השיוך הקודם קודם.');
    if (!ex) await q(c, 'INSERT INTO payer_aliases (apartment_id, alias, alias_norm, note, confirmed_by) VALUES ($1,$2,$3,$4,$5)', [apartmentId, alias.trim(), norm, note ?? null, adminId(actor)]);
    await audit(c, actor, 'alias.add', 'apartment', apartmentId, { alias });
  });
  await refreshProposals(pool);
}
export async function updateAlias(actor: Actor, aliasId: number, alias: string, note: string) {
  const name = alias.trim();
  const norm = nameKey(name);
  if (!norm || name.length > 80 || note.length > 80) throw new UserError('שם משלם או הערה לא תקינים');
  const apartmentId = await tx(async (c) => {
    const previous = await one(c, 'SELECT apartment_id, alias, note FROM payer_aliases WHERE id=$1 AND removed_at IS NULL FOR UPDATE', [aliasId]);
    if (!previous) throw new UserError('שם המשלם לא נמצא', 404);
    try {
      await q(c, 'UPDATE payer_aliases SET alias=$2, alias_norm=$3, note=$4 WHERE id=$1', [aliasId, name, norm, note.trim() || null]);
    } catch (error) {
      if ((error as { constraint?: string }).constraint === 'payer_aliases_active') throw new UserError('השם כבר קיים ברשימת שמות המשלמים');
      throw error;
    }
    await audit(c, actor, 'alias.update', 'apartment', previous.apartment_id, { aliasId, previous: previous.alias, previousNote: previous.note, alias: name, note });
    return previous.apartment_id;
  });
  await refreshProposals(pool);
  return apartmentId;
}

export async function removeAlias(actor: Actor, aliasId: number) {
  const r = await one(pool, 'UPDATE payer_aliases SET removed_at=now() WHERE id=$1 AND removed_at IS NULL RETURNING apartment_id, alias', [aliasId]);
  if (r) await audit(pool, actor, 'alias.remove', 'apartment', r.apartment_id, { alias: r.alias });
  await refreshProposals(pool);
}

export async function batchCounts(db: Db, batchId: number) {
  const rows = await q<{ status: string; n: number }>(db, 'SELECT status, count(*)::int n FROM import_rows WHERE batch_id=$1 GROUP BY status', [batchId]);
  const c: Record<string, number> = { staged: 0, deferred: 0, linked: 0, posted: 0, reversed: 0, skipped: 0 };
  for (const r of rows) c[r.status] = r.n;
  const out: Record<'staged' | 'deferred' | 'linked' | 'posted' | 'reversed' | 'skipped' | 'total' | 'unresolved', number> = {
    staged: c.staged, deferred: c.deferred, linked: c.linked, posted: c.posted, reversed: c.reversed, skipped: c.skipped,
    total: Object.values(c).reduce((a, b) => a + b, 0), unresolved: c.staged + c.deferred };
  return out;
}

export function diffDaysSafe(a: string, b: string) { return Math.abs(diffDays(a, b)); }
