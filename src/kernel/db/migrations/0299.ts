export const v299: readonly string[] = [
  `create index sources_space_visibility on sources(space_id, deleted_at, kind, visibility, id);
  create index stored_files_by_target on stored_file_refs(target, origin, name);
  create index run_artifacts_space_run on run_artifacts(space_id, run_id, id);`,
];
