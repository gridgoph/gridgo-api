# Shop team messages (preview)

Report 1ED90704. Use the supplier [design preview](DESIGN_PREVIEW_API.md)
with the signed-in person's session, `X-GRIDGO-Role: supplier` and
`X-GRIDGO-Shop-Id` for the selected shop. All responses are private, no-store.
On a role, account, shop or access change discard conversations, presence,
cursors and outstanding replies. Use the [ordinary inbox](ORDER_CLIENT_SHOP_CHAT_API.md)
when preview is unavailable.

The shop must be approved and active with an active enrolled owner. Each
participant must independently be an active, enrolled account in the same
review audience with an active Owner, Manager or Staff membership there.
Test Operations identities are excluded from the directory and deliveries,
including in review shops.
No access through a business ID, invitation, shared PIN, another role, support
or a previous membership. A transferred shop excludes its former owner at
the original business ID. Manager registrations use the recorded sign-up
role to distinguish that case. A person with other roles uses only their selected
supplier context. A disabled switch or withdrawn enrollment takes effect on
the next request. Expect 401 for no session, 403 for forbidden role or shop
access, 404 for unavailable preview or thread. Never infer permissions from a bubble.

## Inbox and bubbles

`GET /me/team-chats?filter=all&limit=50&offset=0` returns
`{group,members,threads,unreadCount,clientUnreadCount,teamUnreadCount,nextOffset}`.

- `group` is `{threadId:"group",unread}`. Always show it first as Team.
- `members` excludes self and lists available peers even without messages.
  Each is `{threadId,firstName,role,photoFileId,online,lastActiveAt,unread}`.
  Roles are `owner|manager|staff`. Use the first initial for a null photo or
  the [team photo](SHOP_TEAM_API.md) download route. Use the opaque
  `threadId` for direct chat. Online peers sort first, then most recent
  direct conversation, then first name and thread ID.
- `threads` contains existing client rows with `type:"client"` and team rows
  `{type:"team",threadId,kind:"group"|"direct",lastMessage,updatedAt,unread}`
  with at least one message. Look up the peer in members by threadId.
  Filters are `all` (default), `clients`, `team`, `needs_reply` and `mine`.
  The last two select client rows only. Unanswered client rows lead All
  and Clients. Then sort by newest activity with stable ties. Show a dot
  for `needsReply`. Keep the separate support shortcut below All.
- Counts are for the signed-in person across all visible threads, independent
  of page and filter. `unreadCount` is the sum. Offset starts at zero, limit
  is 1–100 and nextOffset is null at the end. Invalid input gives 400.
  Client threads still open via the order chat routes. Team messages never
  answer a client or change Mine, which follows the accepting worker.

## Foreground activity

`POST /me/team-chats/presence` with `{}` returns `{lastActiveAt}`. Send once
on entering the foreground and about once a minute while the supplier app
or selected shop tab is visible. Stop on background, logout or shop switch.
Only this action updates the caller's activity for that shop. The server
sets the time. List reads, logins, push, other apps and background work
do not renew it. After five minutes peers see `online:false,lastActiveAt:null`.
There is no activity history endpoint. Dates are UTC ISO strings.

## Group and private chat

Use the supplied threadId (including `group`) in these routes.

| Method | Route | Body | Result |
| --- | --- | --- | --- |
| GET | `/me/team-chats/:threadId?limit=50&after=:messageId` | | `{threadId,messages,nextAfter}` |
| POST | `/me/team-chats/:threadId/messages` | `{"body":"Ready at the counter"}` | 201 `{message}` |
| POST | `/me/team-chats/:threadId/read` | `{"messageId":"…"}` | `{ok:true}` |

Messages are `{id,body,senderFirstName,mine,createdAt}`. Send trimmed text
of 1–1,000 UTF-16 units. No attachments. Up to 30 sends per person in ten
minutes per API process (429). GET pages forward in insertion order (limit
1–100). Omit after initially. nextAfter is null on the final page. Poll
after the last displayed ID while visible. Acknowledge the last displayed
message to mark through that point for this person only. Repeated and older
acknowledgements are safe. Invalid or inaccessible cursors give 400.

Only the two current participants can open a direct conversation, including
when an owner is outside the pair. Group delivery includes eligible members
at send time. New members start with new messages. Removed members disappear
immediately and lose access. Messages already delivered to remaining members
keep their original first-name label. No team message, presence, counter or
preview appears in order chats, support, event streams or push.

## Compatibility

Migration 1798571300000 adds empty private message, delivery and presence
tables. Apply before the server update. No switch, enrollment, order,
assignment, product, money or existing chat changes. Existing Android, iOS
and web callers of `GET /me/shop-chats` keep their filters and response shape.
