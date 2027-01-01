// bob#613: Google's place in the rehearsal of private-talk-account.sh. Node loads it before bob.
// Only 127.0.0.1 is really asked; a file `offline` in the home cuts the connection. What bob asks
// to revoke stands in a file outside the home, which outlives the account.
import { appendFileSync, existsSync } from "node:fs";

const real = globalThis.fetch;
const REVOKED = "/private/tmp/bob-613-revoked";
const API = "https://www.googleapis.com/auth/";
const at = (time) => ({ dateTime: `2026-12-23T${time}:00Z` });
const ANSWERS = [
  [
    /\/token$/,
    () => ({
      ...{ access_token: "access-1", refresh_token: "1//refresh-1", expires_in: 3599 },
      scope: `${API}gmail.readonly ${API}calendar.readonly`,
    }),
  ],
  [
    /\/revoke$/,
    ({ body }) => {
      appendFileSync(REVOKED, `${body}\n`);
      return {};
    },
  ],
  [/\/profile$/, () => ({ emailAddress: "agent-a@example.com" })],
  [/\/labels$/, () => ({ labels: [{ id: "INBOX", name: "INBOX", type: "system" }] })],
  [/\/calendarList\//, () => ({ id: "owner-a@example.com", accessRole: "reader" })],
  [
    /\/events$/,
    () => ({ items: [{ id: "e1", summary: "d", start: at("15:00"), end: at("15:30") }] }),
  ],
];

globalThis.fetch = async (address, init) => {
  const { hostname, pathname } = new URL(address);
  if (hostname === "127.0.0.1") return await real(address, init);
  if (existsSync(`${process.env.HOME}/offline`)) throw new TypeError("fetch failed");
  const answer = ANSWERS.find(([path]) => path.test(pathname))?.[1];
  return answer ? Response.json(answer(init)) : new Response("{}", { status: 404 });
};
