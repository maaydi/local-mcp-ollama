import { createHash, timingSafeEqual } from "node:crypto";

export function bearerTokenMatches(token: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = digest(`Bearer ${token}`);
  return (authorization: string | undefined) =>
    timingSafeEqual(digest(authorization ?? ""), expected);
}
