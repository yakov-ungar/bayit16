CREATE TABLE expense_commitments (
  id SERIAL PRIMARY KEY,
  due_date DATE NOT NULL,
  supplier TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT,
  amount BIGINT NOT NULL CHECK (amount > 0),
  created_by INT REFERENCES admins(id),
  canceled_at TIMESTAMPTZ
);

CREATE INDEX expense_commitments_due ON expense_commitments (due_date) WHERE canceled_at IS NULL;
ALTER TABLE expenses ADD COLUMN commitment_id INT REFERENCES expense_commitments(id);
CREATE UNIQUE INDEX expenses_one_active_per_commitment ON expenses (commitment_id)
  WHERE commitment_id IS NOT NULL AND archived_at IS NULL;
