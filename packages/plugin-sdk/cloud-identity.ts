/** A credential command executed in the cloud sandbox, verified by the plugin's authenticator. */
export type CloudIdentity = {
  command: string;
  authenticator: string;
  /** Command names to look for during the sandbox probe. */
  commands?: string[];
};
