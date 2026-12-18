/** Bounded transport samples are not part of the security audit trail. */
export const v285: readonly string[] = [
  `create table decision_send_samples (
    id integer primary key, sample_key text not null unique, at integer not null, detail text not null
  );
  create index decision_send_samples_at on decision_send_samples(at);`,
];
