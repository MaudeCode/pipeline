import { createHmac, generateKeyPairSync } from "node:crypto";
import { jwtVerify } from "jose";
import { MINUTE, type Harness } from "./harness";

export function app(repository: string, appId: string, storefront: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const config = {
    repository, appId, bundleId: "example." + appId, platform: "IOS", storefront, account: "team" + appId,
    groupId: "group" + appId, publicLink: "https://testflight.apple.com/join/test" + appId, webhookSecret: "synthetic-secret-" + appId,
  };
  return {
    config, publicKey, key: { issuerId: "issuer" + appId, keyId: "key" + appId, privateKey: privateKey.export({ format: "pem", type: "pkcs8" }) },
    group: ["old"], enabled: true, selected: "old", state: "READY_FOR_DISTRIBUTION", version: "1.0", live: "1.0", status: 200, reads: 0, selectionNumber: "",
    builds: [
      { id: "old", number: "1", external: "IN_BETA_TESTING", expired: false },
      { id: "new", number: "2", external: "BETA_APPROVED", expired: false },
    ],
  };
}
const resource = (type: string, id: string, attributes = {}) => ({ type, id, attributes });
const link = (type: string, id: string) => ({ data: { type, id } });
export type App = ReturnType<typeof app>;

export function applePeer(apps: App[], now: () => number) {
  const fetchApple = async (input: URL | RequestInfo, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") return new Response(null, { status: 405 });
    const url = new URL(String(input));
    const path = url.pathname;
    const param = (key: string) => url.searchParams.get(key);
    const auth = new Headers(init?.headers).get("authorization");
    const date = new Date(now() - MINUTE).toISOString();
    const denied = () => new Response(null, { status: 403 });
    if (url.origin === "https://itunes.apple.com" && path === "/lookup" && !auth) {
      const target = apps.find(({ config: c }) => c.appId === param("id") && c.storefront === param("country"));
      return target ? Response.json({ results: [{ trackId: Number(target.config.appId), bundleId: target.config.bundleId, version: target.live, currentVersionReleaseDate: date }] }) : denied();
    }
    if (!auth || url.origin !== "https://api.appstoreconnect.apple.com") return denied();
    for (const peer of apps) {
      const { config: c, key, builds } = peer;
      const token = await jwtVerify(auth.slice(7), peer.publicKey, { issuer: key.issuerId, audience: "appstoreconnect-v1", currentDate: new Date(now()) }).catch(() => null);
      if (token?.protectedHeader.kid !== key.keyId) continue;
      if (path === "/v1/apps/" + c.appId) {
        peer.reads++;
        if (peer.status !== 200) return new Response(null, { status: peer.status, headers: { "retry-after": "120" } });
        return Response.json({ data: resource("apps", c.appId, { bundleId: c.bundleId }) });
      }
      if (path === "/v1/betaGroups" && param("filter[app]") === c.appId) return Response.json({
        data: [resource("betaGroups", c.groupId, { isInternalGroup: false, publicLinkEnabled: peer.enabled, publicLink: c.publicLink })],
      });
      const id = (suffix: string) => c.appId + "-" + suffix;
      if (path === "/v1/betaGroups/" + c.groupId + "/relationships/builds") return Response.json({ data: peer.group.map(b => resource("builds", id(b))) });
      const build = (b: App["builds"][number]) => resource("builds", id(b.id), { version: b.number, expired: b.expired, processingState: "VALID" });
      if (path === "/v1/builds" && param("filter[app]") === c.appId && param("filter[preReleaseVersion.platform]") === "IOS" &&
        param("include")?.includes("preReleaseVersion") && param("include")?.includes("buildBetaDetail")) {
        const b = builds[param("cursor") ? 0 : 1]!;
        return Response.json({
          data: [{ ...build(b), relationships: { preReleaseVersion: link("preReleaseVersions", "v"), buildBetaDetail: link("buildBetaDetails", id(b.id)) } }],
          included: [resource("preReleaseVersions", "v", { version: peer.version, platform: "IOS" }),
            resource("buildBetaDetails", id(b.id), { internalBuildState: "IN_BETA_TESTING", externalBuildState: b.external })],
          links: { next: param("cursor") ? null : url.href + "&cursor=second" },
        });
      }
      if (path === "/v1/apps/" + c.appId + "/appStoreVersions" && param("include") === "build") {
        const chosen = build(builds.find(b => b.id === peer.selected)!);
        if (peer.selectionNumber) Object.assign(chosen.attributes, { version: peer.selectionNumber });
        return Response.json({
          data: [{ ...resource("appStoreVersions", "s", { platform: "IOS", versionString: peer.version, appVersionState: peer.state }), relationships: { build: link("builds", chosen.id) } }],
          included: [chosen],
        });
      }
    }
    return denied();
  };
  return { env: {
    APPLE_APPS: JSON.stringify(apps.map(p => p.config)),
    APPLE_ACCOUNTS: JSON.stringify(Object.fromEntries(apps.map(p => [p.config.account, p.key]))),
  }, fetchApple };
}

export const appleEvent = (call: Harness["call"], p: App, id: string, secret = p.config.webhookSecret) => {
  const body = { data: { id, type: "buildBetaDetailExternalBuildStateUpdated", relationships: { instance: link("buildBetaDetails", "old") } } };
  const signature = createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");
  return call("POST", "/webhooks/apple/" + p.config.appId, body, { authorization: "", "x-apple-signature": "hmacsha256=" + signature });
};
