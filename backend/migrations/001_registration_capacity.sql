-- Required for duplicate prevention and seat-safe concurrent registration.
-- If this index fails, inspect existing duplicate user_id/event_id rows before rerunning.
CREATE UNIQUE INDEX IF NOT EXISTS registrations_user_event_unique
    ON public.registrations (user_id, event_id);

CREATE OR REPLACE FUNCTION public.campusconnect_register_event(p_user_id uuid, p_event_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
    event_row public.events%ROWTYPE;
    registration_row public.registrations%ROWTYPE;
    registered_count bigint;
BEGIN
    IF p_user_id IS NULL OR p_event_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'registration_ids_required';
    END IF;

    -- Serialize every registration-related operation for this event without
    -- requiring UPDATE privileges on the public events row.
    PERFORM pg_advisory_xact_lock(hashtextextended('campusconnect:event:' || p_event_id::text, 0));

    SELECT * INTO event_row
    FROM public.events
    WHERE id = p_event_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'event_not_found';
    END IF;
    IF lower(coalesce(event_row.status, 'open')) = 'closed' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'event_closed';
    END IF;
    IF EXISTS (
        SELECT 1 FROM public.registrations
        WHERE user_id = p_user_id AND event_id = p_event_id
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'duplicate_registration';
    END IF;

    SELECT count(*) INTO registered_count
    FROM public.registrations
    WHERE event_id = p_event_id;
    IF event_row.capacity IS NOT NULL AND registered_count >= event_row.capacity THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'event_full';
    END IF;

    INSERT INTO public.registrations (user_id, event_id)
    VALUES (p_user_id, p_event_id)
    RETURNING * INTO registration_row;
    RETURN to_jsonb(registration_row);
END;
$$;
CREATE OR REPLACE FUNCTION public.campusconnect_unregister_event(p_user_id uuid, p_event_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
    event_row public.events%ROWTYPE;
    registration_row public.registrations%ROWTYPE;
BEGIN
    IF p_user_id IS NULL OR p_event_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'registration_ids_required';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('campusconnect:event:' || p_event_id::text, 0));

    SELECT * INTO event_row
    FROM public.events
    WHERE id = p_event_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'event_not_found';
    END IF;

    DELETE FROM public.registrations
    WHERE user_id = p_user_id AND event_id = p_event_id
    RETURNING * INTO registration_row;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'registration_not_found';
    END IF;
    RETURN to_jsonb(registration_row);
END;
$$;

CREATE OR REPLACE FUNCTION public.campusconnect_update_event(
    p_event_id uuid,
    p_organizer_id uuid,
    p_title text,
    p_capacity integer,
    p_status text
)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
    event_row public.events%ROWTYPE;
    registered_count bigint;
BEGIN
    IF p_event_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'event_id_required';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('campusconnect:event:' || p_event_id::text, 0));

    SELECT * INTO event_row
    FROM public.events
    WHERE id = p_event_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'event_not_found';
    END IF;
    IF p_organizer_id IS NULL OR event_row.organizer_id IS DISTINCT FROM p_organizer_id THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'not_event_organizer';
    END IF;

    SELECT count(*) INTO registered_count
    FROM public.registrations
    WHERE event_id = p_event_id;
    IF p_capacity IS NOT NULL AND p_capacity < registered_count THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'capacity_below_registrations';
    END IF;
    IF (p_capacity IS NOT NULL AND p_capacity < 1) OR p_title IS NULL OR length(trim(p_title)) = 0 OR p_status IS NULL OR lower(p_status) NOT IN ('open', 'closed') THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'invalid_event_values';
    END IF;

    UPDATE public.events
    SET title = p_title, capacity = p_capacity, status = lower(p_status)
    WHERE id = p_event_id
    RETURNING * INTO event_row;
    RETURN to_jsonb(event_row);
END;
$$;

CREATE OR REPLACE FUNCTION public.campusconnect_delete_event(p_event_id uuid, p_organizer_id uuid)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
    event_row public.events%ROWTYPE;
BEGIN
    IF p_event_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'event_id_required';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('campusconnect:event:' || p_event_id::text, 0));

    SELECT * INTO event_row
    FROM public.events
    WHERE id = p_event_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'event_not_found';
    END IF;
    IF p_organizer_id IS NULL OR event_row.organizer_id IS DISTINCT FROM p_organizer_id THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'not_event_organizer';
    END IF;

    DELETE FROM public.registrations WHERE event_id = p_event_id;
    DELETE FROM public.events WHERE id = p_event_id;
    RETURN true;
END;
$$;

-- Refresh PostgREST's function cache so the new RPC endpoints are available immediately.
NOTIFY pgrst, 'reload schema';
