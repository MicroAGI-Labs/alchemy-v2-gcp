import * as compute from "@distilled.cloud/gcp/compute_v1";
import { Resource } from "alchemy";
import { Unowned } from "alchemy/AdoptPolicy";
import type { ScopedPlanStatusSession } from "alchemy/Cli/Cli";
import { deepEqual, isResolved, somePropsAreDifferent } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { gcpInternalLabels, hasAlchemyLabels, normalizeStringMap } from "../Tags.ts";
import type * as GCP from "../Providers.ts";
import { makeAwaitRegionOperation } from "./Operations.ts";

/**
 * A regional compute Address. The intended use here is a **Private
 * Service Connect consumer endpoint IP** — a single internal address
 * reserved in a subnet (`addressType=INTERNAL`, `purpose=GCE_ENDPOINT`)
 * that a `ForwardingRule` then binds to a producer service attachment
 * (e.g. a Cloud SQL instance in another VPC).
 *
 * For global PSA *ranges* (`purpose=VPC_PEERING`) use
 * {@link GlobalAddress} — that is a different API surface
 * (`globalAddresses` vs regional `addresses`).
 *
 * A reserved **external** address (`addressType=EXTERNAL`, no
 * `subnetwork`) is the other supported shape — e.g. the fixed source IP
 * of a Cloud NAT gateway ({@link Router} `nats[].natIps`).
 *
 * Adoption uses the labels field (Address carries `labels` +
 * `labelFingerprint`).
 *
 * @section Reserving a PSC endpoint IP
 * @example Internal address inside a subnet for a PSC forwarding rule
 * ```typescript
 * const endpointIp = yield* GCP.Address("DbPscAddress", {
 *   project: hostProject.projectId,
 *   region: "europe-west1",
 *   subnetwork: pscSubnet.selfLink,
 *   address: "10.0.16.5",
 * });
 * ```
 *
 * @section Reserving a static external IP
 * @example Standard-tier external address for a Cloud NAT gateway
 * ```typescript
 * const natIp = yield* GCP.Address("EgressNatIp", {
 *   project: hostProject.projectId,
 *   region: "europe-west4",
 *   addressType: "EXTERNAL",
 *   networkTier: "STANDARD",
 * });
 * ```
 */
export type AddressProps = {
  /** GCP project ID hosting the address. Immutable — replace if changed. */
  project: string;
  /** GCP region. Addresses are regional — a different region requires replace. */
  region: string;
  /**
   * Address name. Defaults to `createPhysicalName({ id, lowercase: true,
   * maxLength: 63 })`. Immutable — replace if changed.
   */
  name?: string;
  /** Description (free-form). Set on create; immutable. */
  description?: string;
  /**
   * Internal vs external. Defaults to `INTERNAL` (the only value that
   * makes sense for a PSC endpoint IP). Immutable — replace.
   */
  addressType?: "INTERNAL" | "EXTERNAL";
  /**
   * Address purpose. For a PSC endpoint IP use `GCE_ENDPOINT` (the
   * default GCP assigns to plain internal addresses). Immutable — replace.
   */
  purpose?: "GCE_ENDPOINT" | "SHARED_LOADBALANCER_VIP" | "DNS_RESOLVER";
  /**
   * URL of the subnetwork the address is allocated from. Pass
   * `subnet.selfLink` from a `GCP.Subnetwork` to make alchemy sequence
   * the address after the subnet. Required for INTERNAL addresses;
   * omit for an EXTERNAL IPv4 address. Immutable — replace.
   */
  subnetwork?: string;
  /**
   * Network Service Tier of an EXTERNAL address. Omitted means the
   * project's default tier. Every address assigned to one Cloud NAT
   * gateway must share a tier. Not applicable to INTERNAL addresses.
   * Immutable — replace; an explicitly named address must also change
   * its name, as for every other immutable field here.
   */
  networkTier?: "PREMIUM" | "STANDARD";
  /**
   * Explicit IP to reserve inside the subnet's range. If omitted, GCP
   * picks one. Immutable — replace.
   */
  address?: string;
  /**
   * Resource labels. Alchemy internal labels (`alchemy_app`,
   * `alchemy_stage`, `alchemy_id`) are merged on top automatically and
   * are reserved. Mutable via `setLabels`.
   */
  labels?: Record<string, string>;
};

export type AddressAttributes = {
  /** Address name. */
  name: string;
  /** GCP project ID, threaded through from props for delete/read. */
  project: string;
  /** GCP region, threaded through from props for delete/read. */
  region: string;
  /** Server-defined URL. */
  selfLink: string;
  /** Server-assigned numeric id. */
  id: string;
  /** The reserved IP. */
  address: string;
  /** Address type. */
  addressType: string | undefined;
  /** Purpose. */
  purpose: string | undefined;
  /** Subnetwork URL. */
  subnetwork: string | undefined;
  /** Network Service Tier (`PREMIUM` / `STANDARD`); set by GCP for external addresses. */
  networkTier: string | undefined;
  /** Status: `RESERVING`, `RESERVED`, `IN_USE`. */
  status: string | undefined;
  /** Labels currently set, including the alchemy internals. */
  labels: Record<string, string>;
};

export type Address = Resource<
  "GCP.Address",
  AddressProps,
  AddressAttributes,
  never,
  GCP.Providers
>;
export const Address = Resource<Address>("GCP.Address");

export const toAddressAttributes = (
  a: compute.Address,
  parent: { project: string; region: string },
): AddressAttributes => ({
  name: a.name ?? "",
  project: parent.project,
  region: parent.region,
  selfLink: a.selfLink ?? "",
  id: a.id ?? "",
  address: a.address ?? "",
  addressType: a.addressType,
  purpose: a.purpose,
  subnetwork: a.subnetwork,
  networkTier: a.networkTier,
  status: a.status,
  labels: normalizeStringMap(a.labels) ?? {},
});

/** Reject shapes GCP would refuse, before any API call. */
export const validateAddressProps = (news: AddressProps): string | undefined => {
  const type = news.addressType ?? "INTERNAL";
  if (type === "INTERNAL" && !news.subnetwork) {
    return "Address: subnetwork is required for an INTERNAL address";
  }
  if (type === "INTERNAL" && news.networkTier) {
    return "Address: networkTier applies only to EXTERNAL addresses";
  }
  if (type === "EXTERNAL" && news.purpose) {
    return "Address: purpose applies only to INTERNAL addresses";
  }
  return undefined;
};

const ADDRESS_IMMUTABLE = [
  "addressType",
  "purpose",
  "subnetwork",
  "networkTier",
  "address",
] as const;

/**
 * Plan-time decision. A changed immutable field replaces the address, but
 * a replacement that keeps the same project, region and explicit name
 * would "create" the very address that already exists: `reconcile` finds
 * it by name and reuses it unchanged, then the engine deletes the old
 * generation — the same physical address. Refuse that and ask for a new
 * name instead (same guard as `GCP.Network`).
 */
/**
 * The physical name `reconcile` targets. A declared name wins; otherwise the
 * name already recorded in `output` is reused, and only a resource with
 * neither gets a generated one. Generated names embed the instance ID, and
 * state adopted through `read` after state loss carries a fresh instance ID,
 * so regenerating would target a different address than the one recovered.
 */
export const addressNameToReconcile = (
  declared: string | undefined,
  output: { readonly name?: string } | undefined,
): string | undefined => declared ?? (output?.name || undefined);

export const diffAddress = Effect.fn(function* (
  olds: Partial<AddressProps>,
  news: AddressProps,
  output?: Partial<AddressAttributes>,
) {
  // The physical name is what `output` records. Pinning a generated name
  // (`name: <the live name>`) changes the props but not the address, and
  // must not be planned as a replacement of the address by itself.
  // Project and region come from `output` first for the same reason: state
  // recovered through `read` has attributes but no old props.
  const priorName = output?.name || olds.name;
  const priorProject = output?.project || olds.project;
  const priorRegion = output?.region || olds.region;
  const sameAddress =
    (priorProject === undefined || priorProject === news.project) &&
    (priorRegion === undefined || priorRegion === news.region) &&
    (news.name !== undefined
      ? priorName === undefined || priorName === news.name
      : olds.name === undefined);
  if (!sameAddress) return { action: "replace" } as const;
  // No old declaration (first create, or state recovered without props):
  // there is nothing to compare, and `reconcile` checks the live address.
  if (olds.project === undefined) return undefined;
  if (!somePropsAreDifferent(olds as AddressProps, news, [...ADDRESS_IMMUTABLE])) {
    return undefined;
  }
  if (news.name !== undefined) {
    return yield* Effect.fail(new Error(
      `Address ${news.name}: addressType, purpose, subnetwork, networkTier and address are immutable. ` +
      "Choose a new address name to replace an explicitly named address safely.",
    ));
  }
  return { action: "replace" } as const;
});

/**
 * Why a live address found by name cannot stand in for the declaration,
 * or `undefined` when it can. Type, tier, purpose, subnetwork and the IP
 * itself are fixed at create, so an address adopted by name (or one that
 * won a create race) with other values would otherwise be labelled and
 * reported as converged. Only declared values are compared, and a field
 * the API did not return is not treated as a mismatch.
 */
export const addressIncompatibility = (
  observed: Pick<compute.Address, "addressType" | "networkTier" | "address" | "purpose" | "subnetwork">,
  news: AddressProps,
): string | undefined => {
  // Subnetworks come back as full URLs; compare from `projects/` on.
  const path = (value: string) => value.replace(/^.*?(?=projects\/)/, "");
  const type = news.addressType ?? "INTERNAL";
  if (observed.addressType !== undefined && observed.addressType !== type) {
    return `addressType is ${observed.addressType}, not ${type}`;
  }
  if (news.networkTier !== undefined && observed.networkTier !== undefined &&
    observed.networkTier !== news.networkTier) {
    return `networkTier is ${observed.networkTier}, not ${news.networkTier}`;
  }
  if (news.address !== undefined && observed.address !== undefined &&
    observed.address !== news.address) {
    return `address is ${observed.address}, not ${news.address}`;
  }
  if (news.purpose !== undefined && observed.purpose !== undefined &&
    observed.purpose !== news.purpose) {
    return `purpose is ${observed.purpose}, not ${news.purpose}`;
  }
  if (news.subnetwork !== undefined && observed.subnetwork !== undefined &&
    path(observed.subnetwork) !== path(news.subnetwork)) {
    return `subnetwork is ${path(observed.subnetwork)}, not ${path(news.subnetwork)}`;
  }
  return undefined;
};

/** Create payload, shared with unit tests to verify the internal/external shapes. */
export const toAddressCreateBody = (
  news: AddressProps,
  name: string,
  labels: Record<string, string>,
): compute.Address => ({
  name,
  ...(news.description ? { description: news.description } : {}),
  addressType: news.addressType ?? "INTERNAL",
  ...(news.purpose ? { purpose: news.purpose } : {}),
  ...(news.subnetwork ? { subnetwork: news.subnetwork } : {}),
  ...(news.networkTier ? { networkTier: news.networkTier } : {}),
  ...(news.address ? { address: news.address } : {}),
  labels,
});

export const AddressProvider = () =>
  Provider.effect(
    Address,
    Effect.gen(function* () {
      const getAddresses = yield* compute.getAddresses;
      const insertAddresses = yield* compute.insertAddresses;
      const deleteAddresses = yield* compute.deleteAddresses;
      const setLabelsAddresses = yield* compute.setLabelsAddresses;
      const getRegionOperations = yield* compute.getRegionOperations;
      const awaitOp = makeAwaitRegionOperation(getRegionOperations);

      const observe = (project: string, region: string, name: string) =>
        getAddresses({ project, region, address: name }).pipe(
          Effect.catchTag("NotFound", () =>
            Effect.succeed(undefined as compute.Address | undefined),
          ),
          Effect.catchTag("Forbidden", () =>
            Effect.succeed(undefined as compute.Address | undefined),
          ),
        );

      const syncLabels = Effect.fn(function* (args: {
        project: string;
        region: string;
        observed: compute.Address;
        desired: Record<string, string>;
        session: ScopedPlanStatusSession;
      }) {
        if (deepEqual(args.observed.labels ?? {}, args.desired)) return;
        const op = yield* setLabelsAddresses({
          project: args.project,
          region: args.region,
          resource: args.observed.name ?? "",
          body: {
            labels: args.desired,
            labelFingerprint: args.observed.labelFingerprint,
          },
        });
        if (op.name) {
          yield* awaitOp(args.project, args.region, op.name, args.session);
        }
      });

      return {
        nuke: { skip: true },
        list: () => Effect.succeed([]),
        stables: ["name", "project", "region", "selfLink", "id", "address"],
        diff: Effect.fn(function* ({ news, olds = {}, output }) {
          if (!isResolved(news)) return undefined;
          return yield* diffAddress(olds, news, output);
        }),
        reconcile: Effect.fn(function* ({ id, news, output, session }) {
          const invalid = validateAddressProps(news);
          if (invalid) return yield* Effect.fail(new Error(invalid));
          const internalLabels = yield* gcpInternalLabels(id);
          const desiredName =
            addressNameToReconcile(news.name, output) ??
            (yield* createPhysicalName({ id, maxLength: 63 })).toLowerCase();
          const desiredLabels: Record<string, string> = {
            ...(news.labels ?? {}),
            ...internalLabels,
          };

          let observed = yield* observe(news.project, news.region, desiredName);

          if (!observed) {
            const body = toAddressCreateBody(news, desiredName, desiredLabels);
            const op = yield* insertAddresses({
              project: news.project,
              region: news.region,
              body,
            }).pipe(
              Effect.catchTag("Conflict", () =>
                Effect.succeed(undefined as compute.Operation | undefined),
              ),
            );
            if (op?.name) {
              yield* awaitOp(news.project, news.region, op.name, session);
            }
            observed = yield* getAddresses({
              project: news.project,
              region: news.region,
              address: desiredName,
            });
          }

          // Fail before any mutation rather than brand an address that can
          // never match the declaration.
          const incompatible = addressIncompatibility(observed, news);
          if (incompatible) {
            return yield* Effect.fail(new Error(
              `Address ${desiredName}: existing address ${incompatible}. ` +
              "Choose a new address name instead of reusing the existing address.",
            ));
          }

          yield* syncLabels({
            project: news.project,
            region: news.region,
            observed,
            desired: desiredLabels,
            session,
          });

          const final = yield* getAddresses({
            project: news.project,
            region: news.region,
            address: desiredName,
          });
          return toAddressAttributes(final, {
            project: news.project,
            region: news.region,
          });
        }),
        delete: Effect.fn(function* ({ output, session }) {
          const deletion = deleteAddresses({
            project: output.project,
            region: output.region,
            address: output.name,
          }).pipe(
            Effect.flatMap((op) =>
              op.name
                ? awaitOp(output.project, output.region, op.name, session)
                : Effect.succeed(op),
            ),
          );
          yield* deletion.pipe(
            Effect.catchTag("NotFound", () => Effect.void),
            // 400 "is being used by ..." comes back while a forwarding
            // rule or Cloud NAT gateway still references the address.
            // That consumer must go first (alchemy's dep order handles
            // this when it consumes `address.selfLink`); surface the
            // error rather than silently swallowing.
          );
        }),
        read: Effect.fn(function* ({ id, output, olds }) {
          const project = output?.project ?? olds?.project;
          const region = output?.region ?? olds?.region;
          if (!project || !region) return undefined;
          const name =
            output?.name ??
            olds?.name ??
            (yield* createPhysicalName({ id, maxLength: 63 })).toLowerCase();
          const observed = yield* observe(project, region, name);
          if (!observed) return undefined;
          const attrs = toAddressAttributes(observed, { project, region });
          return (yield* hasAlchemyLabels(id, normalizeStringMap(observed.labels)))
            ? attrs
            : Unowned(attrs);
        }),
      };
    }),
  );
