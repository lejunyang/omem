/**
 * A member's own capture used to store their messages as `sender_kind = 'owner'` on the row every copy shares, so they
 * read as the installation owner's words. Give them back: the senders known as another user here, by their bot id or
 * the lark-cli id linked to it.
 */
export const v301: readonly string[] = [
  `update lark_messages set sender_kind='user' where sender_kind='owner'
    and sender_id in (select external_id from identities where channel='lark' and user_id<>'owner'
      union select p.cli_open_id from lark_people p join identities i on i.external_id=p.bot_open_id where i.channel='lark' and i.user_id<>'owner' and p.cli_open_id is not null
      union select p.bot_open_id from lark_people p join identities i on i.external_id=p.cli_open_id where i.channel='lark' and i.user_id<>'owner' and p.bot_open_id is not null)
    and sender_id not in (select external_id from identities where channel='lark' and user_id='owner');`,
];
