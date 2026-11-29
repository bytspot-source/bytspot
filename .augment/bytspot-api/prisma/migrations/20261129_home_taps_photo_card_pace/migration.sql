-- Growth tab: Home's photo card and Pick your pace are counted as blocks too.
ALTER TABLE "home_taps" DROP CONSTRAINT IF EXISTS "home_taps_block";
ALTER TABLE "home_taps" ADD CONSTRAINT "home_taps_block" CHECK ("block" IN ('todays_pick', 'featured_service', 'start_here', 'near_you_now', 'weather', 'music', 'explore', 'pick_your_pace', 'tonight_events', 'local_services'));
