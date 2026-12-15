-- An issued bill's amounts can never change. The app may only change its status, cancellation details and print count.
REVOKE UPDATE ON bills FROM hb_app;
GRANT UPDATE (status, cancelled_by, cancel_reason, cancelled_at, print_count) ON bills TO hb_app;
