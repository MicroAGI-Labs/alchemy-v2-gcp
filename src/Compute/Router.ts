import * as compute from "@distilled.cloud/gcp/compute_v1";
import { Resource } from "alchemy";
import { Unowned } from "alchemy/AdoptPolicy";
import { deepEqual, isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  descriptionHasAlchemyMarker,
  gcpAlchemyDescription,
  stripAlchemyMarker,
} from "../Tags.ts";
import type * as GCP from "../Providers.ts";
import { makeAwaitRegionOperation } from "./Operations.ts";

/** Which ranges of one subnetwork a NAT gateway serves. */
export type RouterNatSubnetwork = {
  /**
   * Subnetwork URL. Pass `subnet.selfLink` from a `GCP.Subnetwork` so
   * alchemy sequences the router after the subnet.
   */
  name: string;
  /**
   * Ranges of the subnetwork to translate. Defaults to `["ALL_IP_RANGES"]`.
   * The only valid multi-value combination is `PRIMARY_IP_RANGE` together
   * with `LIST_OF_SECONDARY_IP_RANGES`.
   */
  sourceIpRangesToNat?: ReadonlyArray<
    "ALL_IP_RANGES" | "PRIMARY_IP_RANGE" | "LIST_OF_SECONDARY_IP_RANGES"
  >;
  /**
   * Secondary range names to translate. Required with, and only valid
   * with, `LIST_OF_SECONDARY_IP_RANGES`.
   */
  secondaryIpRangeNames?: ReadonlyArray<string>;
};

/** One Public Cloud NAT gateway hosted on the router. */
export type RouterNatProps = {
  /** Gateway name, unique within the router. */
  name: string;
  /**
   * Reserved external addresses the gateway translates to — pass
   * `address.selfLink` from `GCP.Address` resources. When set the gateway
   * uses only these (`MANUAL_ONLY`), which is what makes the egress IP
   * fixed; when omitted GCP allocates and may change addresses
   * (`AUTO_ONLY`). All addresses must share one Network Service Tier.
   */
  natIps?: ReadonlyArray<string>;
  /**
   * Subnetworks (and which of their ranges) the gateway serves. When
   * omitted it serves every range of every subnet of the network in the
   * region. Cloud NAT cannot be scoped to individual VMs: it serves any VM
   * interface without an external IP in the listed ranges, and alias
   * (Pod) ranges even on VMs that have one, unless the VM masquerades
   * them first.
   */
  subnetworks?: ReadonlyArray<RouterNatSubnetwork>;
  /** Ports reserved per VM. Defaults to 64. Must be a power of two with dynamic allocation. */
  minPortsPerVm?: number;
  /** Upper bound per VM; only valid with `enableDynamicPortAllocation`. */
  maxPortsPerVm?: number;
  /** Grow a VM's port allocation on demand. Defaults to false. Excludes endpoint-independent mapping. */
  enableDynamicPortAllocation?: boolean;
  /** Endpoint-independent mapping. Defaults to false. */
  enableEndpointIndependentMapping?: boolean;
  /** Network Service Tier for auto-allocated addresses. Omitted means the project default. */
  autoNetworkTier?: "PREMIUM" | "STANDARD";
  /** Cloud Logging for the gateway. Omitted means disabled. */
  logConfig?: {
    enable: boolean;
    /** Defaults to `ALL`. */
    filter?: "ERRORS_ONLY" | "TRANSLATIONS_ONLY" | "ALL";
  };
};

/**
 * A regional Cloud Router, used here as the host of **Public Cloud NAT**
 * gateways: outbound internet access, optionally from fixed reserved
 * addresses, for VMs and GKE nodes that have no external IP.
 *
 * The resource owns the router's complete `nats` list — a gateway added
 * out of band is removed on the next deploy. BGP sessions, interfaces and
 * NAT rules are not modelled. In a Shared VPC the router (and so its
 * gateways) must be created in the host project.
 *
 * Routers have no labels, so adoption is gated on a description marker,
 * as for {@link Firewall}.
 *
 * @section Fixed egress IP for private GKE nodes
 * @example NAT one subnet's node and Pod ranges through a reserved address
 * ```typescript
 * const natIp = yield* GCP.Address("EgressNatIp", {
 *   project: host.projectId,
 *   region: "europe-west4",
 *   addressType: "EXTERNAL",
 *   networkTier: "STANDARD",
 * });
 * yield* GCP.Router("EgressRouter", {
 *   project: host.projectId,
 *   region: "europe-west4",
 *   network: vpc.selfLink,
 *   nats: [{
 *     name: "egress",
 *     natIps: [natIp.selfLink],
 *     subnetworks: [{
 *       name: subnet.selfLink,
 *       sourceIpRangesToNat: ["PRIMARY_IP_RANGE", "LIST_OF_SECONDARY_IP_RANGES"],
 *       secondaryIpRangeNames: ["gke-pods"],
 *     }],
 *   }],
 * });
 * ```
 */
export type RouterProps = {
  /** GCP project ID hosting the router. Immutable — replace if changed. */
  project: string;
  /** GCP region. Immutable — replace if changed. */
  region: string;
  /**
   * Router name. Defaults to `createPhysicalName({ id, lowercase: true,
   * maxLength: 63 })`. Immutable — replace if changed.
   */
  name?: string;
  /** Free-form description, stored after the alchemy ownership marker. Mutable. */
  description?: string;
  /**
   * URL of the VPC network. Pass `network.selfLink`. Immutable — replace;
   * an explicitly named router must also change its name.
   */
  network: string;
  /** Cloud NAT gateways on this router. Mutable in place; omitted means none. */
  nats?: ReadonlyArray<RouterNatProps>;
};

export type RouterAttributes = {
  /** Router name. */
  name: string;
  /** GCP project ID, threaded through from props for delete/read. */
  project: string;
  /** GCP region, threaded through from props for delete/read. */
  region: string;
  /** Server-defined URL. */
  selfLink: string;
  /** Server-assigned numeric id. */
  id: string;
  /** Network URL. */
  network: string;
  /** Description without the alchemy marker. */
  description: string | undefined;
  /** Live gateways: name, allocation mode, addresses and source-range mode. */
  nats: ReadonlyArray<{
    name: string;
    natIpAllocateOption: string | undefined;
    natIps: ReadonlyArray<string>;
    sourceSubnetworkIpRangesToNat: string | undefined;
  }>;
};

export type Router = Resource<
  "GCP.Router",
  RouterProps,
  RouterAttributes,
  never,
  GCP.Providers
>;
export const Router = Resource<Router>("GCP.Router");

export const toRouterAttributes = (
  r: compute.Router,
  parent: { project: string; region: string },
): RouterAttributes => ({
  name: r.name ?? "",
  project: parent.project,
  region: parent.region,
  selfLink: r.selfLink ?? "",
  id: r.id ?? "",
  network: r.network ?? "",
  description: stripAlchemyMarker(r.description),
  nats: (r.nats ?? []).map((n) => ({
    name: n.name ?? "",
    natIpAllocateOption: n.natIpAllocateOption,
    natIps: n.natIps ?? [],
    sourceSubnetworkIpRangesToNat: n.sourceSubnetworkIpRangesToNat,
  })),
});

const DEFAULT_MIN_PORTS_PER_VM = 64;
const DEFAULT_MAX_PORTS_PER_VM = 65536;

/**
 * Gateway payload. A PATCH replaces the whole `nats` array, so a field
 * left out here falls back to the server default. The tunables this
 * resource models are therefore always sent explicitly: what the API
 * returns then equals what was sent, and dropping a declared value
 * resets it instead of leaving the old one in place.
 */
export const toRouterNatBody = (nat: RouterNatProps): compute.RouterNat => ({
  name: nat.name,
  natIpAllocateOption: nat.natIps?.length ? "MANUAL_ONLY" : "AUTO_ONLY",
  natIps: [...(nat.natIps ?? [])],
  sourceSubnetworkIpRangesToNat: nat.subnetworks?.length
    ? "LIST_OF_SUBNETWORKS"
    : "ALL_SUBNETWORKS_ALL_IP_RANGES",
  subnetworks: (nat.subnetworks ?? []).map((s) => ({
    name: s.name,
    sourceIpRangesToNat: [...(s.sourceIpRangesToNat ?? ["ALL_IP_RANGES"])],
    secondaryIpRangeNames: [...(s.secondaryIpRangeNames ?? [])],
  })),
  minPortsPerVm: nat.minPortsPerVm ?? DEFAULT_MIN_PORTS_PER_VM,
  enableDynamicPortAllocation: nat.enableDynamicPortAllocation ?? false,
  ...(nat.maxPortsPerVm !== undefined ? { maxPortsPerVm: nat.maxPortsPerVm } : {}),
  enableEndpointIndependentMapping: nat.enableEndpointIndependentMapping ?? false,
  ...(nat.autoNetworkTier ? { autoNetworkTier: nat.autoNetworkTier } : {}),
  logConfig: {
    enable: nat.logConfig?.enable ?? false,
    filter: nat.logConfig?.filter ?? "ALL",
  },
});

// The API returns full URLs for references sent as partial paths (and the
// reverse is accepted), so compare the project-relative path only.
const resourcePath = (value: string | undefined) =>
  (value ?? "").replace(
    /^https:\/\/(?:www\.googleapis\.com|compute\.googleapis\.com)\/compute\/(?:v1|beta|alpha)\//,
    "",
  );

/**
 * Canonical form of the gateways this resource manages, for comparing a
 * desired payload with the observed router. Order-insensitive, URL-form
 * insensitive, and blind to fields the resource does not model (timeouts,
 * `type`, `endpointTypes`, drain list). `autoNetworkTier` is compared
 * only when declared, because GCP fills it from the project default.
 */
export const normalizedRouterNats = (
  nats: ReadonlyArray<compute.RouterNat> | undefined,
  declaredTier: (name: string) => boolean = () => true,
) =>
  [...(nats ?? [])]
    .map((n) => {
      const dynamic = n.enableDynamicPortAllocation ?? false;
      const logging = n.logConfig?.enable ?? false;
      return {
        name: n.name ?? "",
        natIpAllocateOption: n.natIpAllocateOption ?? "AUTO_ONLY",
        natIps: (n.natIps ?? []).map(resourcePath).sort(),
        sourceSubnetworkIpRangesToNat:
          n.sourceSubnetworkIpRangesToNat ?? "ALL_SUBNETWORKS_ALL_IP_RANGES",
        subnetworks: (n.subnetworks ?? [])
          .map((s) => ({
            name: resourcePath(s.name),
            sourceIpRangesToNat: [...(s.sourceIpRangesToNat?.length ? s.sourceIpRangesToNat : ["ALL_IP_RANGES"])].sort(),
            secondaryIpRangeNames: [...(s.secondaryIpRangeNames ?? [])].sort(),
          }))
          .sort((x, y) => x.name.localeCompare(y.name)),
        minPortsPerVm: n.minPortsPerVm ?? DEFAULT_MIN_PORTS_PER_VM,
        enableDynamicPortAllocation: dynamic,
        // Only meaningful (and only returned) with dynamic allocation.
        maxPortsPerVm: dynamic ? (n.maxPortsPerVm ?? DEFAULT_MAX_PORTS_PER_VM) : undefined,
        enableEndpointIndependentMapping: n.enableEndpointIndependentMapping ?? false,
        autoNetworkTier: declaredTier(n.name ?? "") ? n.autoNetworkTier : undefined,
        logConfig: { enable: logging, filter: logging ? (n.logConfig?.filter ?? "ALL") : undefined },
      };
    })
    .sort((x, y) => x.name.localeCompare(y.name));

/** True when the observed gateways already match the declaration. */
export const routerNatsMatch = (
  observed: ReadonlyArray<compute.RouterNat> | undefined,
  nats: ReadonlyArray<RouterNatProps> | undefined,
): boolean => {
  const declared = new Set(
    (nats ?? []).filter((n) => n.autoNetworkTier !== undefined).map((n) => n.name),
  );
  const tier = (name: string) => declared.has(name);
  return deepEqual(
    normalizedRouterNats(observed, tier),
    normalizedRouterNats((nats ?? []).map(toRouterNatBody), tier),
  );
};

/** Reject gateway shapes GCP would refuse, before any API call. */
export const validateRouterNats = (
  nats: ReadonlyArray<RouterNatProps> | undefined,
): string | undefined => {
  const names = new Set<string>();
  // A gateway without `subnetworks` serves every range of every subnet in
  // the region, so it cannot share the router with any other gateway.
  const catchAll = (nats ?? []).find((nat) => (nat.subnetworks ?? []).length === 0);
  if (catchAll && (nats ?? []).length > 1) {
    return `Router: NAT "${catchAll.name}" lists no subnetworks, so it serves all of them and cannot be combined with another NAT gateway`;
  }
  // Source ranges already claimed, per subnet: "*" for all ranges, "primary",
  // or "secondary:<name>". No range may be served by two gateways.
  const claimed = new Map<string, Map<string, string>>();
  for (const nat of nats ?? []) {
    if (names.has(nat.name)) return `Router: duplicate NAT gateway name "${nat.name}"`;
    names.add(nat.name);
    for (const [field, value] of [["minPortsPerVm", nat.minPortsPerVm], ["maxPortsPerVm", nat.maxPortsPerVm]] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 65536)) {
        return `Router: NAT "${nat.name}" ${field} must be a whole number between 1 and 65536 (got ${value})`;
      }
    }
    if (nat.enableDynamicPortAllocation) {
      const min = nat.minPortsPerVm ?? 64;
      const max = nat.maxPortsPerVm ?? 65536;
      const powerOfTwo = (n: number) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
      if (!powerOfTwo(min) || !powerOfTwo(max) || min < 32 || max > 65536 || min >= max) {
        return `Router: NAT "${nat.name}" with dynamic port allocation needs power-of-two port limits with 32 <= minPortsPerVm < maxPortsPerVm <= 65536 (got ${min} and ${max})`;
      }
    }
    if (nat.enableDynamicPortAllocation && nat.enableEndpointIndependentMapping) {
      return `Router: NAT "${nat.name}" cannot combine dynamic port allocation with endpoint-independent mapping`;
    }
    if (nat.maxPortsPerVm !== undefined && !nat.enableDynamicPortAllocation) {
      return `Router: NAT "${nat.name}" sets maxPortsPerVm without enableDynamicPortAllocation`;
    }
    for (const subnet of nat.subnetworks ?? []) {
      // The API reads an empty list as all ranges; make the caller say so
      // by omitting the field, so range ownership is never guessed.
      if (subnet.sourceIpRangesToNat !== undefined && subnet.sourceIpRangesToNat.length === 0) {
        return `Router: NAT "${nat.name}" has an empty sourceIpRangesToNat; omit it to serve all ranges of the subnet`;
      }
      const ranges = subnet.sourceIpRangesToNat ?? ["ALL_IP_RANGES"];
      const listsSecondary = ranges.includes("LIST_OF_SECONDARY_IP_RANGES");
      const named = (subnet.secondaryIpRangeNames ?? []).length > 0;
      if (listsSecondary !== named) {
        return `Router: NAT "${nat.name}" must set secondaryIpRangeNames exactly when sourceIpRangesToNat includes LIST_OF_SECONDARY_IP_RANGES`;
      }
      if (ranges.length > 1 && (ranges.length !== 2 || !listsSecondary || !ranges.includes("PRIMARY_IP_RANGE"))) {
        return `Router: NAT "${nat.name}" may combine only PRIMARY_IP_RANGE with LIST_OF_SECONDARY_IP_RANGES`;
      }
      const wanted = ranges.flatMap((range) =>
        range === "ALL_IP_RANGES" ? ["*"]
        : range === "PRIMARY_IP_RANGE" ? ["primary"]
        : (subnet.secondaryIpRangeNames ?? []).map((name) => `secondary:${name}`));
      const key = resourcePath(subnet.name);
      const owners = claimed.get(key) ?? new Map<string, string>();
      claimed.set(key, owners);
      for (const range of wanted) {
        const owner = range === "*"
          ? [...owners.values()][0]
          : owners.get(range) ?? owners.get("*");
        if (owner !== undefined) {
          return owner === nat.name
            ? `Router: NAT "${nat.name}" lists the same range of ${key} more than once`
            : `Router: NAT "${nat.name}" and NAT "${owner}" both serve a range of ${key}; source ranges cannot overlap`;
        }
        owners.set(range, nat.name);
      }
    }
  }
  return undefined;
};

/**
 * Plan-time decision. Moving a router to another network replaces it, but
 * a replacement that keeps the same project, region and explicit name
 * would "create" the router that already exists: `reconcile` finds it by
 * name and returns it unchanged, then the engine deletes the old
 * generation — the same physical router and its gateways. Refuse that and
 * ask for a new name instead (same guard as `GCP.Network`).
 */
/**
 * The physical name `reconcile` targets. A declared name wins; otherwise the
 * name already recorded in `output` is reused, and only a resource with
 * neither gets a generated one. Generated names embed the instance ID, and
 * state adopted through `read` after state loss carries a fresh instance ID,
 * so regenerating would target a different router than the one recovered.
 */
export const routerNameToReconcile = (
  declared: string | undefined,
  output: { readonly name?: string } | undefined,
): string | undefined => declared ?? (output?.name || undefined);

export const diffRouter = Effect.fn(function* (
  olds: Partial<RouterProps>,
  news: RouterProps,
  output?: Partial<RouterAttributes>,
) {
  // Fail the plan on a declaration `reconcile` would reject. A delete-first
  // replacement removes the working router before `reconcile` runs, so an
  // invalid declaration caught only there would leave egress down.
  const invalid = validateRouterNats(news.nats);
  if (invalid) return yield* Effect.fail(new Error(invalid));
  // The physical name is what `output` records. Pinning a generated name
  // (`name: <the live name>`) changes the props but not the router, and
  // must not be planned as a replacement of the router by itself.
  // Project and region come from `output` first for the same reason: state
  // recovered through `read` has attributes but no old props.
  const priorName = output?.name || olds.name;
  const priorProject = output?.project || olds.project;
  const priorRegion = output?.region || olds.region;
  const sameRouter =
    (priorProject === undefined || priorProject === news.project) &&
    (priorRegion === undefined || priorRegion === news.region) &&
    (news.name !== undefined
      ? priorName === undefined || priorName === news.name
      : olds.name === undefined);
  const priorNetwork = olds.network ?? output?.network;
  if (!sameRouter) {
    // Public NAT allows one gateway per subnet range in a network and
    // region, across all routers. A renamed router in the same place would
    // be created while the old gateways still serve those ranges, and the
    // create would fail, so the old router is deleted first. Egress through
    // the gateways is down between the delete and the create.
    const samePlace =
      priorProject === news.project &&
      priorRegion === news.region &&
      priorNetwork !== undefined &&
      resourcePath(priorNetwork) === resourcePath(news.network);
    return samePlace && (news.nats ?? []).length > 0
      ? ({ action: "replace", deleteFirst: true } as const)
      : ({ action: "replace" } as const);
  }
  if (!priorNetwork || resourcePath(priorNetwork) === resourcePath(news.network)) {
    return undefined;
  }
  if (news.name !== undefined) {
    return yield* Effect.fail(new Error(
      `Router ${news.name}: network is immutable. ` +
      "Choose a new router name to replace an explicitly named router safely.",
    ));
  }
  return { action: "replace" } as const;
});

export const RouterProvider = () =>
  Provider.effect(
    Router,
    Effect.gen(function* () {
      const getRouters = yield* compute.getRouters;
      const insertRouters = yield* compute.insertRouters;
      const patchRouters = yield* compute.patchRouters;
      const deleteRouters = yield* compute.deleteRouters;
      const listRouters = yield* compute.listRouters;
      const getRegionOperations = yield* compute.getRegionOperations;
      const awaitOp = makeAwaitRegionOperation(getRegionOperations);

      const observe = (project: string, region: string, name: string) =>
        getRouters({ project, region, router: name }).pipe(
          Effect.catchTag("NotFound", () =>
            Effect.succeed(undefined as compute.Router | undefined),
          ),
          Effect.catchTag("Forbidden", () =>
            Effect.succeed(undefined as compute.Router | undefined),
          ),
        );

      return {
        nuke: { skip: true },
        list: () => Effect.succeed([]),
        stables: ["name", "project", "region", "selfLink", "id", "network"],
        diff: Effect.fn(function* ({ news, olds = {}, output }) {
          if (!isResolved(news)) return undefined;
          return yield* diffRouter(olds, news, output);
        }),
        reconcile: Effect.fn(function* ({ id, news, output, session }) {
          const invalid = validateRouterNats(news.nats);
          if (invalid) return yield* Effect.fail(new Error(invalid));
          const desiredName =
            routerNameToReconcile(news.name, output) ??
            (yield* createPhysicalName({ id, maxLength: 63 })).toLowerCase();
          const desiredDescription = yield* gcpAlchemyDescription(
            id,
            news.description,
          );
          const mutableBody = (): compute.Router => ({
            description: desiredDescription,
            nats: (news.nats ?? []).map(toRouterNatBody),
          });

          // 1. Observe — collapse 403 to "missing" alongside 404.
          let observed = yield* observe(news.project, news.region, desiredName);

          // 2. Ensure — create if missing. `Conflict` covers concurrent
          //    creates and state-persistence races.
          if (!observed) {
            const op = yield* insertRouters({
              project: news.project,
              region: news.region,
              body: { name: desiredName, network: news.network, ...mutableBody() },
            }).pipe(
              Effect.catchTag("Conflict", () =>
                Effect.succeed(undefined as compute.Operation | undefined),
              ),
            );
            if (op?.name) {
              yield* awaitOp(news.project, news.region, op.name, session);
            }
            observed = yield* getRouters({
              project: news.project,
              region: news.region,
              router: desiredName,
            });
          }

          // A router found by name (adoption, or a create that lost a race)
          // may sit on another VPC. Its network cannot be changed, and
          // patching gateways onto the wrong network would report success
          // while serving nothing we meant. Fail before any mutation.
          if (resourcePath(observed.network) !== resourcePath(news.network)) {
            return yield* Effect.fail(new Error(
              `Router ${desiredName}: existing router is on network ${observed.network ?? "(none)"}, not ${news.network}. ` +
              "Choose a new router name instead of reusing the existing router.",
            ));
          }

          // 3. Sync — description and the gateway list are PATCHable.
          //    Diff against OBSERVED state (cloud is authoritative).
          if (
            observed.description !== desiredDescription ||
            !routerNatsMatch(observed.nats, news.nats)
          ) {
            const op = yield* patchRouters({
              project: news.project,
              region: news.region,
              router: desiredName,
              body: mutableBody(),
            });
            if (op.name) {
              yield* awaitOp(news.project, news.region, op.name, session);
            }
          }

          const final = yield* getRouters({
            project: news.project,
            region: news.region,
            router: desiredName,
          });
          return toRouterAttributes(final, {
            project: news.project,
            region: news.region,
          });
        }),
        delete: Effect.fn(function* ({ output, session }) {
          const deletion = deleteRouters({
            project: output.project,
            region: output.region,
            router: output.name,
          }).pipe(
            Effect.flatMap((op) =>
              op.name
                ? awaitOp(output.project, output.region, op.name, session)
                : Effect.succeed(op),
            ),
          );
          yield* deletion.pipe(Effect.catchTag("NotFound", () => Effect.void));
        }),
        read: Effect.fn(function* ({ id, output, olds }) {
          const project = output?.project ?? olds?.project;
          const region = output?.region ?? olds?.region;
          if (!project || !region) return undefined;
          const persistedName = output?.name ?? olds?.name;
          let observed: compute.Router | undefined;
          if (persistedName) {
            observed = yield* observe(project, region, persistedName);
          } else {
            // Cold recovery (lost state): a generated name carries a random
            // per-instance suffix that lived only in state, so probing a
            // freshly generated name can never hit. Scan the region's
            // routers for our description marker instead.
            // `.items` follows nextPageToken, so a router on a later page
            // is still found rather than re-created under a new name.
            const candidates = yield* listRouters.items({ project, region }).pipe(
              Stream.runCollect,
              Effect.catchTag("NotFound", () => Effect.succeed([] as compute.Router[])),
              Effect.catchTag("Forbidden", () => Effect.succeed([] as compute.Router[])),
            );
            for (const candidate of candidates) {
              if (yield* descriptionHasAlchemyMarker(id, candidate.description)) {
                observed = candidate;
                break;
              }
            }
          }
          if (!observed) return undefined;
          const attrs = toRouterAttributes(observed, { project, region });
          return (yield* descriptionHasAlchemyMarker(id, observed.description))
            ? attrs
            : Unowned(attrs);
        }),
      };
    }),
  );
