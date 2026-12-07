import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import {
  addressIncompatibility, addressNameToReconcile, diffAddress, toAddressAttributes, toAddressCreateBody, validateAddressProps,
  type AddressProps,
} from "../../src/Compute/Address.ts";

const internal: AddressProps = {
  project: "host", region: "europe-west1",
  subnetwork: "projects/host/regions/europe-west1/subnetworks/psc",
  address: "10.0.16.5",
};
const external: AddressProps = {
  project: "host", region: "europe-west4",
  addressType: "EXTERNAL", networkTier: "STANDARD",
};

describe("Address shapes", () => {
  test("an internal address keeps its existing payload", () => {
    expect(validateAddressProps(internal)).toBeUndefined();
    expect(toAddressCreateBody(internal, "psc-ip", { alchemy_id: "a" })).toEqual({
      name: "psc-ip", addressType: "INTERNAL", subnetwork: internal.subnetwork,
      address: "10.0.16.5", labels: { alchemy_id: "a" },
    });
  });

  test("an external address carries a tier and no subnetwork", () => {
    expect(validateAddressProps(external)).toBeUndefined();
    const body = toAddressCreateBody(external, "egress", {});
    expect(body).toEqual({ name: "egress", addressType: "EXTERNAL", networkTier: "STANDARD", labels: {} });
    expect(body).not.toHaveProperty("subnetwork");
    // The tier is optional: omitted means the project default.
    expect(toAddressCreateBody({ ...external, networkTier: undefined }, "egress", {})).not.toHaveProperty("networkTier");
  });

  test("rejects shapes GCP would refuse", () => {
    expect(validateAddressProps({ project: "p", region: "r" })).toContain("subnetwork is required");
    expect(validateAddressProps({ ...internal, networkTier: "STANDARD" })).toContain("networkTier");
    expect(validateAddressProps({ ...external, purpose: "GCE_ENDPOINT" })).toContain("purpose");
  });

  test("immutable changes replace a generated name and refuse a fixed one", async () => {
    const named: AddressProps = { ...external, name: "egress" };
    expect(await Effect.runPromise(diffAddress(named, named))).toBeUndefined();
    expect(await Effect.runPromise(diffAddress(named, { ...named, labels: { team: "infra" } }))).toBeUndefined();
    // A same-name replace would reuse the live address unchanged and then
    // delete it as the old generation.
    await expect(Effect.runPromise(diffAddress(named, { ...named, networkTier: "PREMIUM" }))).rejects.toThrow("Choose a new address name");
    await expect(Effect.runPromise(diffAddress({ ...internal, name: "psc" }, { ...internal, name: "psc", address: "10.0.16.6" }))).rejects.toThrow("Choose a new address name");
    expect(await Effect.runPromise(diffAddress(named, { ...named, name: "egress-premium", networkTier: "PREMIUM" }))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffAddress(named, { ...named, region: "europe-west1" }))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffAddress(external, { ...external, networkTier: "PREMIUM" }))).toEqual({ action: "replace" });
  });

  test("pinning a generated name to the live name is not a replacement", async () => {
    const live = { name: "egress" };
    const pinned: AddressProps = { ...external, name: "egress" };
    expect(await Effect.runPromise(diffAddress(external, pinned, live))).toBeUndefined();
    expect(await Effect.runPromise(diffAddress(external, { ...external, name: "other" }, live))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffAddress(pinned, external, live))).toEqual({ action: "replace" });
    await expect(Effect.runPromise(diffAddress(external, { ...pinned, networkTier: "PREMIUM" }, live))).rejects.toThrow("Choose a new address name");
    expect(await Effect.runPromise(diffAddress({}, pinned))).toBeUndefined();
    // Recovered state in another region or project is another address.
    const placed = { ...live, project: "host", region: "europe-west4" };
    expect(await Effect.runPromise(diffAddress({}, pinned, placed))).toBeUndefined();
    expect(await Effect.runPromise(diffAddress({}, { ...pinned, region: "us-east1" }, placed))).toEqual({ action: "replace" });
    expect(await Effect.runPromise(diffAddress({}, { ...pinned, project: "elsewhere" }, placed))).toEqual({ action: "replace" });
  });

  test("reconcile reuses the recovered name instead of generating a new one", () => {
    expect(addressNameToReconcile(undefined, { name: "app-prod-ip-abc123" })).toBe("app-prod-ip-abc123");
    expect(addressNameToReconcile("egress", { name: "app-prod-ip-abc123" })).toBe("egress");
    expect(addressNameToReconcile(undefined, undefined)).toBeUndefined();
  });

  test("an existing address with another type or tier cannot be adopted", () => {
    expect(addressIncompatibility({ addressType: "EXTERNAL", networkTier: "STANDARD" }, external)).toBeUndefined();
    expect(addressIncompatibility({ addressType: "EXTERNAL", networkTier: "PREMIUM" }, external)).toContain("networkTier is PREMIUM");
    expect(addressIncompatibility({ addressType: "INTERNAL" }, external)).toContain("addressType is INTERNAL");
    expect(addressIncompatibility({ addressType: "EXTERNAL", networkTier: "PREMIUM" }, internal)).toContain("addressType is EXTERNAL");
    // An undeclared tier accepts whatever the project default produced.
    expect(addressIncompatibility({ addressType: "EXTERNAL", networkTier: "PREMIUM" }, { ...external, networkTier: undefined })).toBeUndefined();
    expect(addressIncompatibility({ addressType: "INTERNAL", networkTier: "PREMIUM" }, internal)).toBeUndefined();
    // The other create-only fields, with the subnetwork compared by path.
    const live = {
      addressType: "INTERNAL", address: "10.0.16.5", purpose: "GCE_ENDPOINT",
      subnetwork: "https://www.googleapis.com/compute/v1/projects/host/regions/europe-west1/subnetworks/psc",
    };
    expect(addressIncompatibility(live, internal)).toBeUndefined();
    expect(addressIncompatibility({ ...live, address: "10.0.16.9" }, internal)).toContain("address is 10.0.16.9");
    expect(addressIncompatibility({ ...live, subnetwork: live.subnetwork.replace("psc", "other") }, internal)).toContain("subnetwork is");
    expect(addressIncompatibility(live, { ...internal, purpose: "SHARED_LOADBALANCER_VIP" })).toContain("purpose is GCE_ENDPOINT");
    // Sparse observations are not evidence of a mismatch.
    expect(addressIncompatibility({}, external)).toBeUndefined();
  });

  test("attributes surface the observed tier", () => {
    const attrs = toAddressAttributes(
      { name: "egress", address: "34.1.2.3", addressType: "EXTERNAL", networkTier: "STANDARD", status: "RESERVED" },
      { project: "host", region: "europe-west4" },
    );
    expect(attrs).toMatchObject({ address: "34.1.2.3", networkTier: "STANDARD", subnetwork: undefined, labels: {} });
  });
});
