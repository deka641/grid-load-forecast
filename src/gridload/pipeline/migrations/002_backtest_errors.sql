-- Error distribution of each forecast in a backtest run, in MWh per hour, on the same
-- hours as its overall row in backtest_metrics. Runs stored before this table existed
-- have no rows here.
CREATE TABLE backtest_errors (
    run_id                VARCHAR NOT NULL,
    model                 VARCHAR NOT NULL,
    bias                  DOUBLE NOT NULL,   -- mean of forecast minus actual
    p95_abs_error         DOUBLE NOT NULL,   -- 95th percentile of the absolute error
    max_abs_error         DOUBLE NOT NULL,
    hours_above_5_percent DOUBLE NOT NULL,   -- percent of hours with an absolute percentage error above 5 %
    n                     INTEGER NOT NULL,
    PRIMARY KEY (run_id, model)
);
