import { describe, expect, test } from "bun:test";
import { toSettingsBody } from "../../src/Sqladmin/Instance.ts";

const labels = { alchemy_app: "test" };
const ipConfiguration = { privateNetwork: "projects/p/global/networks/n", ipv4Enabled: false };

describe("Cloud SQL settings body", () => {
  test("sends sslMode on its own, without the legacy requireSsl flag", () => {
    const body = toSettingsBody(
      { tier: "db-custom-1-3840", ipConfiguration: { ...ipConfiguration, sslMode: "ENCRYPTED_ONLY" } },
      labels,
    );
    expect(body.ipConfiguration).toEqual({ ...ipConfiguration, sslMode: "ENCRYPTED_ONLY" });
  });

  test("leaves the live mode alone when sslMode is not declared", () => {
    const body = toSettingsBody({ tier: "db-custom-1-3840", ipConfiguration }, labels);
    expect(body.ipConfiguration).toEqual(ipConfiguration);
    expect(body.ipConfiguration).not.toHaveProperty("sslMode");
  });
});
