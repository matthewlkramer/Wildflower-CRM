-- REVIEWED HUMAN-RUN DATA STEP ONLY, AFTER managed Publish of schema 0287.
-- Run the WHOLE file with psql -1 -v ON_ERROR_STOP=1. No automatic startup job.
-- No deletion, reassignment of already-owned tasks, or financial data changes.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE meeting_notes, tasks IN SHARE ROW EXCLUSIVE MODE;
DO $$
DECLARE
  fallback_id text;
  fallback_name text;
  candidates integer;
  n record;
  a record;
  t tasks%ROWTYPE;
  prior_task tasks%ROWTYPE;
  items jsonb;
  task_id text;
  routed integer := 0;
  created integer := 0;
  linked integer := 0;
  changed_notes integer := 0;
  changed boolean;
BEGIN
  SELECT assignee_user_id INTO fallback_id FROM meeting_next_step_settings WHERE id='singleton';
  IF fallback_id IS NULL THEN
    SELECT count(*), min(id) INTO candidates, fallback_id FROM users
    WHERE archived_at IS NULL AND role IN ('admin','team_member','finance')
      AND lower(trim(coalesce(nullif(display_name,''), concat_ws(' ',first_name,last_name))))='erica cantoni';
    IF candidates <> 1 THEN RAISE EXCEPTION 'Configure one active fallback owner in Admin before running this file.'; END IF;
    INSERT INTO meeting_next_step_settings(id,assignee_user_id) VALUES ('singleton',fallback_id);
  END IF;
  SELECT coalesce(nullif(display_name,''),email) INTO fallback_name FROM users
  WHERE id=fallback_id AND archived_at IS NULL AND role IN ('admin','team_member','finance');
  IF fallback_name IS NULL THEN RAISE EXCEPTION 'Configured fallback owner is not an active writable team member.'; END IF;

  IF EXISTS (
    SELECT 1 FROM meeting_notes m CROSS JOIN LATERAL jsonb_array_elements(coalesce(m.action_items,'[]')) AS linked_item(value)
    WHERE nullif(linked_item.value->>'promotedTaskId','') IS NOT NULL
    GROUP BY linked_item.value->>'promotedTaskId' HAVING count(DISTINCT m.id)>1
  ) THEN RAISE EXCEPTION 'A task is linked to multiple meeting notes. Review before backfilling.'; END IF;

  FOR n IN SELECT m.* FROM meeting_notes m
    WHERE jsonb_typeof(m.action_items)='array'
      AND NOT EXISTS (SELECT 1 FROM calendar_events ce WHERE ce.id=m.calendar_event_id AND ce.is_private)
    ORDER BY m.id FOR UPDATE
  LOOP
    items := n.action_items; changed := false;
    FOR a IN SELECT value, ordinality-1 AS idx FROM jsonb_array_elements(items) WITH ORDINALITY
    LOOP
      IF coalesce(a.value->>'kind','task') <> 'task' OR nullif(trim(a.value->>'title'),'') IS NULL THEN CONTINUE; END IF;
      task_id := nullif(a.value->>'promotedTaskId','');
      IF task_id IS NULL THEN
        -- Only genuinely unassigned pending next steps; preserve named owners.
        IF nullif(trim(a.value->>'assigneeName'),'') IS NOT NULL OR nullif(a.value->>'assigneeUserId','') IS NOT NULL THEN CONTINUE; END IF;
        IF EXISTS (SELECT 1 FROM tasks x WHERE lower(trim(x.title))=lower(trim(a.value->>'title'))
          AND (x.person_ids && n.person_ids OR x.organization_ids && n.organization_ids OR x.household_ids && n.household_ids)) THEN
          RAISE EXCEPTION 'Possible unlinked historical task duplicate. Review legacy task-to-note links before backfilling.';
        END IF;
        task_id := 'meeting-backfill-' || md5(n.id || ':' || a.idx::text);
        INSERT INTO tasks(id,title,description,due_date,assignee_user_id,assignment_needs_review,
          source_meeting_note_id,created_by_user_id,person_ids,organization_ids,household_ids,created_at)
        VALUES(task_id,a.value->>'title','From meeting note ' || n.id || '.',
          nullif(a.value->>'dueDate','')::date,fallback_id,true,n.id,n.creator_user_id,n.person_ids,n.organization_ids,n.household_ids,n.created_at)
        RETURNING * INTO t;
        created := created+1;
        INSERT INTO audit_log(id,action,entity_type,entity_id,summary,metadata)
          VALUES ('meeting-step-create-' || md5(task_id),'create','task',task_id,
            'Created unassigned meeting next step for fallback-owner review',jsonb_build_object('source','reviewed_meeting_backfill'));
      ELSE
        SELECT * INTO prior_task FROM tasks WHERE id=task_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'A promoted next step points to a missing task. Review before backfilling.'; END IF;
        IF prior_task.source_meeting_note_id IS NOT NULL AND prior_task.source_meeting_note_id <> n.id THEN
          RAISE EXCEPTION 'Conflicting task provenance. Review before backfilling.';
        END IF;
        IF prior_task.source_meeting_note_id IS NOT NULL AND prior_task.assignee_user_id IS NOT NULL THEN CONTINUE; END IF;
        UPDATE tasks SET source_meeting_note_id=n.id,
          assignee_user_id=coalesce(assignee_user_id,fallback_id),
          assignment_needs_review=assignment_needs_review OR assignee_user_id IS NULL,
          updated_at=now() WHERE id=task_id RETURNING * INTO t;
        IF prior_task.assignee_user_id IS NULL THEN routed := routed+1; END IF;
        IF prior_task.source_meeting_note_id IS NULL THEN linked := linked+1; END IF;
        INSERT INTO audit_log(id,action,entity_type,entity_id,summary,changes,metadata)
          VALUES ('meeting-step-route-' || md5(task_id),'update','task',task_id,
            'Linked meeting next step and preserved or assigned its owner',
            jsonb_build_array(jsonb_build_object('field','assigneeUserId','from',prior_task.assignee_user_id,'to',t.assignee_user_id),
              jsonb_build_object('field','sourceMeetingNoteId','from',prior_task.source_meeting_note_id,'to',n.id)),
            jsonb_build_object('source','reviewed_meeting_backfill'));
      END IF;
      items := jsonb_set(items,ARRAY[a.idx::text],a.value || jsonb_build_object(
        'promotedTaskId',task_id,'assigneeUserId',t.assignee_user_id,
        'assignmentNeedsReview',t.assignment_needs_review));
      changed := true;
    END LOOP;
    IF changed THEN
      UPDATE meeting_notes SET action_items=items,updated_at=now() WHERE id=n.id;
      INSERT INTO audit_log(id,action,entity_type,entity_id,summary,metadata)
        VALUES ('meeting-step-note-' || md5(n.id),'update','meeting_note',n.id,
          'Linked historical meeting next steps to owned CRM tasks',jsonb_build_object('source','reviewed_meeting_backfill'));
      changed_notes := changed_notes+1;
    END IF;
  END LOOP;
  RAISE NOTICE 'Meeting backfill: % existing unassigned tasks routed; % pending unassigned steps created; % provenance links; % notes updated.',
    routed,created,linked,changed_notes;
END $$;
