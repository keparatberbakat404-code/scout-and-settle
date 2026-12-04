/**
 * Live ENS check: proves the discovery path (Universal Resolver via viem)
 * against real names, with no credentials involved.
 *
 * Usage:
 *   npm run test:ens                       # sanity name + vitalik.eth
 *   npx tsx scripts/check-ens.ts a.eth b.eth
 *
 * Sanity expectation (ENS docs): ur.integration-tests.eth resolves to
 * 0x2222222222222222222222222222222222222222.
 */
import { createEnsClient, resolveAgent } from "../src/ens/discovery.js";

const SANITY_NAME = "ur.integration-tests.eth";
const SANITY_EXPECTED = "0x2222222222222222222222222222222222222222";

async function main() {
  const client = createEnsClient("mainnet");
  const extra = process.argv.slice(2);

  const sanity = await resolveAgent(client, SANITY_NAME);
  console.log(`[sanity] ${SANITY_NAME} -> ${sanity.address}`);
  console.log(
    `[sanity] matches ENS docs expectation: ${sanity.address === SANITY_EXPECTED}`,
  );

  for (const name of ["vitalik.eth", ...extra]) {
    const p = await resolveAgent(client, name);
    console.log(`\n[${name}]`);
    console.log(`  address:        ${p.address}`);
    console.log(`  description:    ${p.description}`);
    console.log(`  url:            ${p.url}`);
    console.log(`  avatar:         ${p.avatar}`);
    console.log(`  capabilities:   ${p.capabilities}`);
    console.log(`  endpoint:       ${p.endpoint}`);
    console.log(`  price:          ${p.price}`);
    console.log(`  payment chain:  ${p.paymentChain}`);
    console.log(`  payment acct:   ${p.paymentAccount}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
