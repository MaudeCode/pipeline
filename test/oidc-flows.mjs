import assert from "node:assert/strict";
import { required } from "./browser-helpers.mjs";

/** @param {import("./browser-helpers.mjs").Demo} demo */
export async function checkOidcFlows({ engine, origin, out, context, page, idp }) {
  await page.goto("about:blank");
  await context.clearCookies();
  idp.autoApproveAs = { sub: "user-ada", name: "Ada", groups: ["admins"] };
  await page.goto(origin + "/auth/oidc/login");
  await page.locator("#first-view").waitFor({ state: "attached" });
  for (const [width, height] of /** @type {const} */ ([[1280, 800], [382, 580]])) {
    await page.setViewportSize({ width, height });
    await page.goto("about:blank");
    await context.clearCookies({ name: "gs_session" });
    await page.goto(origin + "/history?next=https%3A%2F%2Foutside.example%2F&probe=%22%3E%3Cscript%3E");
    await page.locator("#first-view").waitFor({ state: "attached" });
    assert.equal(page.url(), origin + "/history?next=https%3A%2F%2Foutside.example%2F&probe=%22%3E%3Cscript%3E", "SSO must restore the local return target verbatim");
    await page.screenshot({ path: `${out}/${engine}-${width}-sso-restored.png` });
  }
  idp.autoApproveAs = undefined;
  // A fresh browser whose provider session ended: the silent check asks for login, and one interactive sign-in returns to the page.
  idp.signInAs = { sub: "user-ada", name: "Ada", groups: ["admins"] };
  await page.goto("about:blank");
  await context.clearCookies();
  await page.goto(origin + "/runs?repository=example-org%2Fapi");
  await page.locator("#first-view").waitFor({ state: "attached" });
  assert.equal(page.url(), origin + "/runs?repository=example-org%2Fapi", "A fresh visit must sign in and return to the requested page");
  await page.screenshot({ path: `${out}/${engine}-sso-fresh-visit.png` });
  idp.signInAs = undefined;
  // The provider session has ended and the person cancels the interactive sign-in.
  await page.goto("about:blank");
  await context.clearCookies({ name: "gs_session" });
  await page.goto(origin + "/history");
  await page.locator('form[action="/login"]').waitFor();
  assert.equal((await context.cookies(origin)).find(cookie => cookie.name === "gs_sso")?.value, "0", "A cancelled sign-in must stop automatic sign-in");
  await page.reload();
  await page.locator('form[action="/login"]').waitFor();
  assert.equal(new URL(page.url()).origin, origin, "Provider denial must not loop back to the provider");
  await page.screenshot({ path: `${out}/${engine}-sso-login-required.png` });
  idp.autoApproveAs = { sub: "user-ada", name: "Ada", groups: ["admins"] };
  await page.getByRole("link", { name: "Sign in with Pocket ID" }).click();
  await page.locator("#first-view").waitFor({ state: "attached" });
  await page.goto("about:blank");
  await context.clearCookies({ name: "gs_session" });
  const pending = await context.request.get(origin + "/history", { maxRedirects: 0 });
  const delayedCallback = idp.approve(required(pending.headers().location), idp.autoApproveAs);
  await context.request.post(origin + "/logout", { maxRedirects: 0 });
  await page.goto(delayedCallback);
  await page.locator('#first-view, form[action="/login"]').first().waitFor({ state: "attached" });
  assert.equal(await page.locator('form[action="/login"]').count(), 1, "Sign-out must invalidate an in-flight SSO callback");
  await page.goto(origin + "/");
  await page.locator('form[action="/login"]').waitFor();
  console.log(`${engine}: a fresh visit signs in through the provider; an active provider restores the page; a cancelled sign-in and explicit logout stay signed out`);
}
