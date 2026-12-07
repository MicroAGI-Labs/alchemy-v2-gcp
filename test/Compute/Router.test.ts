import { describe, expect, test } from "bun:test";
import * as compute from "@distilled.cloud/gcp/compute_v1";
import { Credentials } from "@distilled.cloud/gcp/Credentials";
import { Unowned } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import {
  Router, RouterProvider, diffRouter, routerNameToReconcile, routerNatsMatch, toRouterNatBody, validateRouterNats,
  type RouterNatProps, type RouterProps,
} from "../../src/Compute/Router.ts";

const api = "https://www.googleapis.com/compute/v1/";
const subnet = "projects/host/regions/europe-west4/subnetworks/research";
const ip = "projects/host/regions/europe-west4/addresses/egress";
const nat: RouterNatProps = {
  name: "egress",
  natIps: [ip],
  subnetworks: [{
    name: subnet,
    sourceIpRangesToNat: ["PRIMARY_IP_RANGE", "LIST_OF_SECONDARY_IP_RANGES"],
    secondaryIpRangeNames: ["gke-pods"],
  }],
};
const desired: RouterProps = {
  project: "host", region: "europe-west4", name: "egress-router",
  network: "projects/host/global/networks/vpc", nats: [nat],
};
const base = { id: "egress", fqn: "egress", instanceId: "test", bindings: [], session: { note: () => Effect.void } as never };

describe("Router NAT payload", () => {
  test("reserved addresses and listed subnets select the manual modes", () => {
    expect(toRouterNatBody(nat)).toEqual({
      name: "egress",
      natIpAllocateOption: "MANUAL_ONLY",
      natIps: [ip],
      sourceSubnetworkIpRangesToNat: "LIST_OF_SUBNETWORKS",
      subnetworks: [{
        name: subnet,
        sourceIpRangesToNat: ["PRIMARY_IP_RANGE", "LIST_OF_SECONDARY_IP_RANGES"],
        secondaryIpRangeNames: ["gke-pods"],
      }],
      minPortsPerVm: 64,
      enableDynamicPortAllocation: false,
      enableEndpointIndependentMapping: false,
      logConfig: { enable: false, filter: "ALL" },
    });
  });

  test("a bare gateway auto-allocates and serves every range", () => {
    const body = toRouterNatBody({ name: "all" });
    expect(body.natIpAllocateOption).toBe("AUTO_ONLY");
    expect(body.natIps).toEqual([]);
    expect(body.sourceSubnetworkIpRangesToNat).toBe("ALL_SUBNETWORKS_ALL_IP_RANGES");
    expect(body.subnetworks).toEqual([]);
    expect(body).not.toHaveProperty("maxPortsPerVm");
    expect(body).not.toHaveProperty("autoNetworkTier");
  });

  test("a listed subnet without ranges defaults to all of them", () => {
    expect(toRouterNatBody({ name: "n", subnetworks: [{ name: subnet }] }).subnetworks).toEqual([
      { name: subnet, sourceIpRangesToNat: ["ALL_IP_RANGES"], secondaryIpRangeNames: [] },
    ]);
  });
});

describe("Router NAT comparison", () => {
  // What the API returns for `nat`: full URLs, server-filled fields, sparse defaults.
  const observed: compute.RouterNat = {
    name: "egress",
    type: "PUBLIC",
    endpointTypes: ["ENDPOINT_TYPE_VM"],
    natIpAllocateOption: "MANUAL_ONLY",
    natIps: [`${api}${ip}`],
    sourceSubnetworkIpRangesToNat: "LIST_OF_SUBNETWORKS",
    subnetworks: [{
      name: `${api}${subnet}`,
      sourceIpRangesToNat: ["LIST_OF_SECONDARY_IP_RANGES", "PRIMARY_IP_RANGE"],
      secondaryIpRangeNames: ["gke-pods"],
    }],
    minPortsPerVm: 64,
    autoNetworkTier: "STANDARD",
    udpIdleTimeoutSec: 30,
    enableEndpointIndependentMapping: false,
  };

  test("accepts the server's canonical form of the declaration", () => {
    expect(routerNatsMatch([observed], [nat])).toBe(true);
    expect(routerNatsMatch([{ ...observed, logConfig: { enable: false } }], [nat])).toBe(true);
    expect(routerNatsMatch(undefined, undefined)).toBe(true);
    expect(routerNatsMatch([], [])).toBe(true);
  });

  test("detects real differences", () => {
    expect(routerNatsMatch([observed], [])).toBe(false);
    expect(routerNatsMatch([], [nat])).toBe(false);
    expect(routerNatsMatch([observed], [{ ...nat, natIps: [`${ip}-2`] }])).toBe(false);
    expect(routerNatsMatch([observed], [{ ...nat, natIps: [ip, `${ip}-2`] }])).toBe(false);
    expect(routerNatsMatch([observed], [{ ...nat, natIps: undefined }])).toBe(false);
    expect(routerNatsMatch([observed], [{ ...nat, subnetworks: undefined }])).toBe(false);
    expect(routerNatsMatch([observed], [{ ...nat, subnetworks: [{ ...nat.subnetworks![0]!, secondaryIpRangeNames: ["gke-pods", "gke-pods-b"] }] }])).toBe(false);
    expect(routerNatsMatch([observed], [{ ...nat, minPortsPerVm: 128 }])).toBe(false);
    expect(routerNatsMatch([observed], [{ ...nat, logConfig: { enable: true } }])).toBe(false);
    expect(routerNatsMatch([observed], [{ ...nat, name: "renamed" }])).toBe(false);
    expect(routerNatsMatch([observed, { ...observed, name: "manual" }], [nat])).toBe(false);
  });

  test("a declared value that is later dropped is a difference, so it resets", () => {
    expect(routerNatsMatch([{ ...observed, minPortsPerVm: 128 }], [nat])).toBe(false);
    expect(routerNatsMatch([{ ...observed, logConfig: { enable: true, filter: "ERRORS_ONLY" } }], [nat])).toBe(false);
  });

  test("the auto tier is compared only when declared", () => {
    expect(routerNatsMatch([observed], [{ ...nat, autoNetworkTier: "STANDARD" }])).toBe(true);
    expect(routerNatsMatch([observed], [{ ...nat, autoNetworkTier: "PREMIUM" }])).toBe(false);
  });

  test("the port ceiling matters only with dynamic allocation", () => {
    const dynamic = { ...observed, enableDynamicPortAllocation: true, maxPortsPerVm: 65536 };
    expect(routerNatsMatch([dynamic], [{ ...nat, enableDynamicPortAllocation: true }])).toBe(true);
    expect(routerNatsMatch([dynamic], [{ ...nat, enableDynamicPortAllocation: true, maxPortsPerVm: 1024 }])).toBe(false);
    expect(routerNatsMatch([dynamic], [nat])).toBe(false);
  });

  test("gateway order is irrelevant", () => {
    const second = { ...nat, name: "second" };
    expect(routerNatsMatch([{ ...observed, name: "second" }, observed], [nat, second])).toBe(true);
  });
});

describe("Router NAT validation", () => {
  test("accepts the supported shapes", () => {
    expect(validateRouterNats(undefined)).toBeUndefined();
    expect(validateRouterNats([{ name: "all" }])).toBeUndefined();
    const elsewhere = "projects/host/regions/europe-west4/subnetworks/other";
    expect(validateRouterNats([nat, { name: "second", subnetworks: [{ name: elsewhere }] }])).toBeUndefined();
    expect(validateRouterNats([{ name: "n", subnetworks: [{ name: subnet, sourceIpRangesToNat: ["PRIMARY_IP_RANGE"] }] }])).toBeUndefined();
  });

  test("rejects what GCP would refuse", () => {
    expect(validateRouterNats([nat, nat])).toContain("duplicate");
    // No source range may be served twice, whichever way it is spelled.
    const full = `https://www.googleapis.com/compute/v1/${subnet}`;
    const onSubnet = (name: string, s: NonNullable<RouterNatProps["subnetworks"]>[number]): RouterNatProps => ({ name, subnetworks: [s] });
    const primary = { name: subnet, sourceIpRangesToNat: ["PRIMARY_IP_RANGE" as const] };
    const pods = { name: full, sourceIpRangesToNat: ["LIST_OF_SECONDARY_IP_RANGES" as const], secondaryIpRangeNames: ["pods"] };
    expect(validateRouterNats([onSubnet("a", primary), onSubnet("b", { ...primary, name: full })])).toContain("cannot overlap");
    expect(validateRouterNats([onSubnet("a", { name: subnet }), onSubnet("b", pods)])).toContain("cannot overlap");
    expect(validateRouterNats([onSubnet("a", pods), onSubnet("b", { name: subnet })])).toContain("cannot overlap");
    expect(validateRouterNats([onSubnet("a", pods), onSubnet("b", { ...pods, secondaryIpRangeNames: ["svc", "pods"] })])).toContain("cannot overlap");
    expect(validateRouterNats([{ name: "a", subnetworks: [primary, primary] }])).toContain("more than once");
    // Disjoint ranges of one subnet may be split across gateways.
    expect(validateRouterNats([onSubnet("a", primary), onSubnet("b", pods)])).toBeUndefined();
    // Dynamic allocation needs power-of-two limits with min below max.
    const dynamic = { ...nat, enableDynamicPortAllocation: true };
    expect(validateRouterNats([dynamic])).toBeUndefined();
    expect(validateRouterNats([{ ...dynamic, minPortsPerVm: 32, maxPortsPerVm: 1024 }])).toBeUndefined();
    expect(validateRouterNats([{ ...dynamic, minPortsPerVm: 48 }])).toContain("power-of-two");
    expect(validateRouterNats([{ ...dynamic, minPortsPerVm: 16 }])).toContain("power-of-two");
    expect(validateRouterNats([{ ...dynamic, minPortsPerVm: 1024, maxPortsPerVm: 512 }])).toContain("power-of-two");
    expect(validateRouterNats([{ ...dynamic, minPortsPerVm: 64, maxPortsPerVm: 64 }])).toContain("power-of-two");
    expect(validateRouterNats([{ ...dynamic, maxPortsPerVm: 131072 }])).toContain("between 1 and 65536");
    // Static allocation still needs a sane port count.
    expect(validateRouterNats([{ ...nat, minPortsPerVm: -1 }])).toContain("between 1 and 65536");
    expect(validateRouterNats([{ ...nat, minPortsPerVm: 0 }])).toContain("between 1 and 65536");
    expect(validateRouterNats([{ ...nat, minPortsPerVm: 64.5 }])).toContain("between 1 and 65536");
    expect(validateRouterNats([{ ...nat, minPortsPerVm: 100 }])).toBeUndefined();
    // An empty range list would silently mean all ranges.
    expect(validateRouterNats([{ name: "n", subnetworks: [{ name: subnet, sourceIpRangesToNat: [] }] }])).toContain("empty sourceIpRangesToNat");
    // A catch-all gateway already serves the other gateway's ranges.
    expect(validateRouterNats([nat, { name: "all" }])).toContain("cannot be combined");
    expect(validateRouterNats([{ name: "all" }, { name: "all-2" }])).toContain("cannot be combined");
    expect(validateRouterNats([{ ...nat, enableDynamicPortAllocation: true, enableEndpointIndependentMapping: true }])).toContain("endpoint-independent");
    expect(validateRouterNats([{ ...nat, maxPortsPerVm: 1024 }])).toContain("maxPortsPerVm");
    expect(validateRouterNats([{ name: "n", subnetworks: [{ name: subnet, secondaryIpRangeNames: ["gke-pods"] }] }])).toContain("secondaryIpRangeNames");
    expect(validateRouterNats([{ name: "n", subnetworks: [{ name: subnet, sourceIpRangesToNat: ["LIST_OF_SECONDARY_IP_RANGES"] }] }])).toContain("secondaryIpRangeNames");
    expect(validateRouterNats([{ name: "n", subnetworks: [{ name: subnet, sourceIpRangesToNat: ["ALL_IP_RANGES", "PRIMARY_IP_RANGE"] }] }])).toContain("may combine only");
  });
});

describe("Router replacement guard", () => {
  const other = "projects/host/global/networks/other";
  test("an unchanged or equivalently spelled network is not a change", async () => {
    expect(await Effect.runPromise(diffRouter(desired, desired))).toBeUndefined();
    expect(await Effect.runPromise(diffRouter(desired, { ...desired, network: `${api}${desired.network}` }))).toBeUndefined();
    expect(await Effect.runPromise(diffRouter(desired, { ...desired, nats: [] }))).toBeUndefined();
  });

  test("a new identity replaces", async () => {
    expect(await Effect.runPromise(diffRouter(desired, { ...desired, name: "egress-router-2", network: other }))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffRouter(desired, { ...desired, region: "europe-west1" }))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffRouter({ ...desired, name: undefined }, { ...desired, name: undefined, network: other }))).toEqual({ action: "replace" });
  });

  test("pinning a generated name to the live name is not a replacement", async () => {
    // Props go from no name to `name: <physical name>`; the router is the same.
    const generated = { ...desired, name: undefined };
    const live = { name: "egress-router", network: `${api}${desired.network}` };
    expect(await Effect.runPromise(diffRouter(generated, desired, live))).toBeUndefined();
    // Pinning to a different name really is another router.
    expect(await Effect.runPromise(diffRouter(generated, { ...desired, name: "something-else" }, live))).toMatchObject({ action: "replace" });
    // Un-pinning generates a new name, so that replaces too.
    expect(await Effect.runPromise(diffRouter(desired, generated, live))).toMatchObject({ action: "replace" });
    // The network guard still applies while pinning.
    await expect(Effect.runPromise(diffRouter(generated, { ...desired, network: other }, live))).rejects.toThrow("Choose a new router name");
    // Recovered state with no old props still knows the live network.
    await expect(Effect.runPromise(diffRouter({}, { ...desired, network: other }, live))).rejects.toThrow("Choose a new router name");
    // Recovered state in another region or project is another router.
    const placed = { ...live, project: desired.project, region: desired.region };
    expect(await Effect.runPromise(diffRouter({}, desired, placed))).toBeUndefined();
    expect(await Effect.runPromise(diffRouter({}, { ...desired, region: "us-east1" }, placed))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffRouter({}, { ...desired, project: "elsewhere" }, placed))).toEqual({ action: "replace" });
    // No prior state at all: nothing to compare, the engine creates.
    expect(await Effect.runPromise(diffRouter({}, desired))).toBeUndefined();
  });

  test("a rename in place deletes the old router first when it carries NAT gateways", async () => {
    // Two gateways cannot serve the same ranges at once, even on two routers.
    const renamed = { ...desired, name: "renamed" };
    expect((desired.nats ?? []).length).toBeGreaterThan(0);
    expect(await Effect.runPromise(diffRouter(desired, renamed))).toEqual({ action: "replace", deleteFirst: true });
    // An invalid declaration fails the plan before anything is deleted.
    await expect(Effect.runPromise(diffRouter(desired, { ...renamed, nats: [nat, nat] }))).rejects.toThrow("duplicate");
    await expect(Effect.runPromise(diffRouter(desired, { ...desired, nats: [nat, nat] }))).rejects.toThrow("duplicate");
    // Without gateways, or when moving elsewhere, nothing overlaps.
    expect(await Effect.runPromise(diffRouter({ ...desired, nats: undefined }, { ...renamed, nats: undefined }))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffRouter(desired, { ...renamed, region: "us-east1" }))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffRouter(desired, { ...renamed, project: "elsewhere" }))).toEqual({ action: "replace" });
  });

  test("reconcile reuses the recovered name instead of generating a new one", () => {
    // read → reconcile after state loss: no declared name, recovered output.
    expect(routerNameToReconcile(undefined, { name: "app-prod-router-abc123" })).toBe("app-prod-router-abc123");
    // A declared name always wins.
    expect(routerNameToReconcile("egress-router", { name: "app-prod-router-abc123" })).toBe("egress-router");
    // Greenfield, and replacement (the engine passes no output): generate.
    expect(routerNameToReconcile(undefined, undefined)).toBeUndefined();
    expect(routerNameToReconcile(undefined, {})).toBeUndefined();
  });

  test("moving a fixed-name router to another network is refused", async () => {
    // A same-name replace would reuse the live router and then delete it.
    await expect(Effect.runPromise(diffRouter(desired, { ...desired, network: other }))).rejects.toThrow("Choose a new router name");
  });
});

describe("Router HTTP lifecycle", () => {
  test("creates once, stays idle when converged, patches drift, gates adoption and deletes idempotently", async () => {
    let live: compute.Router | undefined;
    const requests: { method: string; url: string; body?: compute.Router }[] = [];
    const routerUrl = "https://compute.googleapis.com/compute/v1/projects/host/regions/europe-west4/routers/egress-router";
    const json = (request: Parameters<Parameters<typeof HttpClient.make>[0]>[0]) => {
      if (request.body._tag !== "Uint8Array") throw new Error("Unexpected request body");
      return JSON.parse(new TextDecoder().decode(request.body.body)) as compute.Router;
    };
    // Echo a payload the way the API does: full URLs and server-filled fields.
    const stored = (body: compute.Router): compute.Router => ({
      ...body,
      nats: body.nats?.map((n) => ({
        ...n,
        type: "PUBLIC",
        autoNetworkTier: "STANDARD",
        natIps: n.natIps?.map((u) => `${api}${u}`),
        subnetworks: n.subnetworks?.map((s) => ({ ...s, name: `${api}${s.name}` })),
      })),
    });
    const client = HttpClient.make((request) => Effect.sync(() => {
      const respond = (value: unknown, init?: ResponseInit) => HttpClientResponse.fromWeb(request, Response.json(value, init));
      if (request.url.includes("/operations/")) return respond({ status: "DONE" });
      if (request.method === "POST") {
        const body = json(request);
        requests.push({ method: "POST", url: request.url, body });
        live = { ...stored(body), id: "42", selfLink: routerUrl };
        return respond({ name: "create", status: "PENDING" });
      }
      if (request.method === "PATCH") {
        const body = json(request);
        requests.push({ method: "PATCH", url: request.url, body });
        live = { ...live, ...stored(body) };
        return respond({ name: "patch", status: "PENDING" });
      }
      requests.push({ method: request.method, url: request.url });
      if (request.method === "DELETE") {
        if (!live) return respond({ error: { code: 404, status: "NOT_FOUND", message: "Missing router" } }, { status: 404 });
        live = undefined;
        return respond({ name: "delete", status: "PENDING" });
      }
      expect(request.method).toBe("GET");
      // The list is paged: an unrelated router first, ours on the second page.
      if (request.url.endsWith("/routers")) return respond({ items: [{ name: "someone-elses", description: "hand made" }], nextPageToken: "p2" });
      if (request.url.includes("/routers?")) {
        expect(request.url).toContain("pageToken=p2");
        return respond({ items: live ? [live] : [] });
      }
      return live ? respond(live) : respond({ error: { code: 404, status: "NOT_FOUND", message: "Missing router" } }, { status: 404 });
    }));
    const writes = () => requests.filter((r) => r.method !== "GET").map((r) => r.method);
    const program = Effect.gen(function* () {
      const provider = yield* Provider.Provider<Router>(Router.Type);
      const input: Parameters<typeof provider.reconcile>[0] = { ...base, news: desired, olds: undefined, output: undefined };

      const created = yield* provider.reconcile(input);
      expect(created).toMatchObject({ name: "egress-router", project: "host", region: "europe-west4", id: "42", selfLink: routerUrl, description: undefined });
      expect(created.nats).toEqual([{ name: "egress", natIpAllocateOption: "MANUAL_ONLY", natIps: [`${api}${ip}`], sourceSubnetworkIpRangesToNat: "LIST_OF_SUBNETWORKS" }]);
      const insert = requests.find((r) => r.method === "POST")!;
      expect(insert.body?.network).toBe(desired.network);
      expect(insert.body?.description).toBe("[alchemy:app=router-test,stage=test,id=egress]");
      expect(insert.body?.nats?.[0]?.natIps).toEqual([ip]);
      expect(writes()).toEqual(["POST"]);

      // Converged: no further writes, and no replace.
      expect(yield* provider.reconcile({ ...input, olds: desired, output: created })).toEqual(created);
      expect(writes()).toEqual(["POST"]);
      expect(yield* provider.diff!({ ...input, olds: desired, output: created, oldBindings: [], newBindings: [] })).toBeUndefined();
      expect(String(yield* provider.diff!({ ...input, olds: desired, news: { ...desired, network: "projects/host/global/networks/other" }, output: created, oldBindings: [], newBindings: [] }).pipe(Effect.flip))).toContain("Choose a new router name");

      // A gateway added out of band is removed; the whole list is owned.
      live!.nats = [...live!.nats!, { name: "manual", natIpAllocateOption: "AUTO_ONLY" }];
      const repaired = yield* provider.reconcile({ ...input, olds: desired, output: created });
      expect(repaired.nats.map((n) => n.name)).toEqual(["egress"]);
      expect(writes()).toEqual(["POST", "PATCH"]);

      // A second reserved address and a description are patched in place.
      const grown = { ...desired, description: "fixed egress", nats: [{ ...nat, natIps: [ip, `${ip}-2`] }] };
      const updated = yield* provider.reconcile({ ...input, news: grown, olds: desired, output: repaired });
      expect(updated.description).toBe("fixed egress");
      expect(updated.nats[0]?.natIps).toEqual([`${api}${ip}`, `${api}${ip}-2`]);
      expect(requests.at(-2)?.method).toBe("PATCH");
      expect(requests.at(-2)?.body?.description).toBe("[alchemy:app=router-test,stage=test,id=egress] fixed egress");
      expect(writes()).toEqual(["POST", "PATCH", "PATCH"]);

      // A same-named router on another VPC is refused before any write.
      const ours = live!.network;
      live!.network = `${api}projects/host/global/networks/other`;
      const beforeForeign = writes().length;
      expect(String(yield* provider.reconcile({ ...input, news: grown, olds: undefined, output: undefined }).pipe(Effect.flip))).toContain("Choose a new router name");
      expect(writes()).toHaveLength(beforeForeign);
      // The full-URL form of the declared network is the same network.
      live!.network = `${api}${desired.network}`;
      expect((yield* provider.reconcile({ ...input, news: grown, olds: desired, output: updated })).name).toBe("egress-router");
      expect(writes()).toHaveLength(beforeForeign);
      live!.network = ours;

      // Invalid declarations fail before any API call.
      const before = requests.length;
      expect(String(yield* provider.reconcile({ ...input, news: { ...desired, nats: [nat, nat] } }).pipe(Effect.flip))).toContain("duplicate");
      expect(requests).toHaveLength(before);

      // Read: owned by marker, found by listing when state lost the name, unowned otherwise.
      expect(Unowned.is(yield* provider.read!({ ...base, olds: grown, output: updated } as never))).toBe(false);
      const recovered = yield* provider.read!({ ...base, olds: { project: "host", region: "europe-west4" }, output: undefined } as never);
      expect(recovered).toMatchObject({ name: "egress-router", id: "42" });
      expect(requests.at(-1)?.url).toContain("pageToken=p2");
      live!.description = "made by hand";
      expect(Unowned.is(yield* provider.read!({ ...base, olds: grown, output: updated } as never))).toBe(true);
      expect(yield* provider.read!({ ...base, olds: { project: "host", region: "europe-west4" }, output: undefined } as never)).toBeUndefined();

      yield* provider.delete({ ...base, olds: grown, output: updated } as never);
      expect(requests.at(-1)).toEqual({ method: "DELETE", url: routerUrl });
      yield* provider.delete({ ...base, olds: grown, output: updated } as never);
      expect(yield* provider.read!({ ...base, olds: grown, output: updated } as never)).toBeUndefined();
    }).pipe(
      Effect.provide(RouterProvider()), Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(Credentials, Effect.succeed({ accessToken: Redacted.make("unit-test-only") })),
      Effect.provideService(Stage, "test"), Effect.provideService(Stack, { name: "router-test", stage: "test" } as Stack["Service"]),
    );
    await Effect.runPromise(program as Effect.Effect<void>);
  });
});
