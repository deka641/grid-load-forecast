-- Errors of a run that belong to no series (a failed follow-up step such as the
-- forecast or the backtest, or a source that stopped answering) are logged with
-- series_key NULL, so the snapshot and the API can report them.
ALTER TABLE load_log ALTER COLUMN series_key DROP NOT NULL;
