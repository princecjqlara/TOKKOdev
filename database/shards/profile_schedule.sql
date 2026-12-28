-- Install with the primary owner migration. Do not enable until the new
-- application has verified both full-profile and best-time reads.
DO $$
DECLARE job bigint;
BEGIN
    IF EXISTS(SELECT FROM cron.job WHERE jobname='tokko-contact-ownership')
        OR NOT EXISTS(SELECT FROM tokko_operator.profile_control WHERE mode='off' AND NOT readers_verified)
    THEN RAISE EXCEPTION 'Review contact ownership worker'; END IF;
    SELECT cron.schedule('tokko-contact-ownership','1-59/2 * * * *',
        'SELECT tokko_operator.move_profiles(250)') INTO job;
    PERFORM cron.alter_job(job,active:=false);
END $$;
NOTIFY pgrst,'reload schema';
