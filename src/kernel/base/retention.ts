/**
 * How long the records of what the service did stay searchable: search details, errors, hourly service numbers.
 * Three months, so a change can be compared with the weeks before it. Runs and their events are not deleted at all.
 */
export const RUN_DATA_DAYS = 90;
export const runDataSince = (at = Date.now()) => new Date(at - RUN_DATA_DAYS * 86400_000).toISOString();
