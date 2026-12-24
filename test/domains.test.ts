import { namehash, parseAbi, toHex, zeroAddress, type PublicClient } from "viem"
import { mainnet } from "viem/chains"
import { labelhash, packetToBytes } from "viem/ens"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { registerDomainsTools } from "../src/evm/modules/domains/tools.js"
import { connect, fakeNode } from "./helpers/fake-node.js"

const state = vi.hoisted(() => ({ client: undefined as unknown as PublicClient }))
vi.mock("@/evm/services/clients.js", () => ({ getPublicClient: () => state.client }))

const REGISTRY_V1 = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e"
const REGISTRAR_V1 = "0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85"
const REGISTRAR = "0xD6D8369e55c94Ae8AFA714E6cF7AB5bE54D5CC81"
const REGISTRY = "0xf60aba43E1f7F3DAB1186Ff03B561401C9Df85E2"
const UNIVERSAL_HELPER = "0x46AE127D14683Ac74eF151e46ae2117A1A25C676"
const ENS_V1_RESOLVER = "0x394D8EB4a4fDF599384DeAb25F31d111d755c398"
const id = (label: string) => BigInt(labelhash(label))
const EXPIRY = 2_000_000_000n
const EXPIRY_V2 = 2_100_000_000n
const EXPIRY_CLEARED = 18_446_744_073_701_775_615n
const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString()

const OWNER = "0x1111111111111111111111111111111111111111"
const RESOLVER = "0x3333333333333333333333333333333333333333"
const OWNER_V1 = "0x4444444444444444444444444444444444444444"
const RESOLVER_V1 = "0x5555555555555555555555555555555555555555"

type Ens = { v1?: string[]; v2?: string[]; cleared?: string[]; owners?: Record<string, string>; toV1?: string[] }

/**
 * ENS on mainnet: names still in ENSv1 are reserved in ENSv2, with a later expiry and no owner. Names cleared after
 * they expired keep a placeholder expiry in ENSv1. ENSv2 resolves the names in toV1 through the ENSV1Resolver.
 */
function ens({ v1 = [], v2 = [], cleared = [], owners = {}, toV1 = [] }: Ens) {
  const v1Ids = new Set(v1.map(id))
  const v2Ids = new Set(v2.map(id))
  const clearedIds = new Set(cleared.map(id))
  const toV1Names = new Set(toV1.map((name) => toHex(packetToBytes(name))))
  const ownersV2 = new Map(Object.entries(owners).map(([name, owner]) => [toHex(packetToBytes(name)), owner]))
  return fakeNode({
    chainId: 1,
    chain: mainnet,
    contracts: {
      [REGISTRAR]: {
        abi: parseAbi(["function isAvailable(string label) view returns (bool)"]),
        functions: { isAvailable: (label) => !v1.includes(label as string) && !v2.includes(label as string) }
      },
      [REGISTRY]: {
        abi: parseAbi([
          "struct State { uint8 status; uint64 expiry; address latestOwner; uint256 tokenId; uint256 resource; }",
          "function getState(uint256 anyId) view returns (State state)"
        ]),
        functions: {
          getState: (anyId) => {
            const registered = v2Ids.has(anyId as bigint)
            const reserved = v1Ids.has(anyId as bigint)
            return {
              status: registered ? 2 : reserved ? 1 : 0,
              expiry: registered || reserved ? EXPIRY_V2 : 0n,
              latestOwner: registered ? OWNER : zeroAddress,
              tokenId: anyId,
              resource: anyId
            }
          }
        }
      },
      [REGISTRAR_V1]: {
        abi: parseAbi(["function nameExpires(uint256 id) view returns (uint256)"]),
        functions: { nameExpires: (tokenId) => (v1Ids.has(tokenId as bigint) ? EXPIRY : clearedIds.has(tokenId as bigint) ? EXPIRY_CLEARED : 0n) }
      },
      [UNIVERSAL_HELPER]: {
        abi: parseAbi(["function findExactOwner(bytes name) view returns (address)"]),
        functions: { findExactOwner: (name) => ownersV2.get(name as `0x${string}`) ?? zeroAddress }
      },
      // The ENSv1 registry answers for every name, as it does for names that have left it
      [REGISTRY_V1]: {
        abi: parseAbi([
          "function owner(bytes32 node) view returns (address)",
          "function resolver(bytes32 node) view returns (address)"
        ]),
        functions: { owner: () => OWNER_V1, resolver: () => RESOLVER_V1 }
      },
      [mainnet.contracts.ensUniversalResolver.address]: {
        abi: parseAbi([
          "function findResolver(bytes name) view returns (address, bytes32, uint256)",
          "function resolveWithGateways(bytes name, bytes data, string[] gateways) view returns (bytes, address)"
        ]),
        functions: {
          findResolver: (name) => [toV1Names.has(name as `0x${string}`) ? ENS_V1_RESOLVER : RESOLVER, namehash("nick.eth"), 0n],
          resolveWithGateways: () => ["0x", RESOLVER]
        }
      }
    }
  }).client
}

let tools: Awaited<ReturnType<typeof connect>>
beforeAll(async () => {
  tools = await connect(registerDomainsTools)
})
afterAll(() => tools.close())

describe("check_ens_availability", () => {
  it("asks the .eth registrar, so a taken name without an address record is not reported available", async () => {
    state.client = ens({ v1: ["vitalik"] })
    const taken = await tools.call("check_ens_availability", { name: "vitalik" })
    expect(taken.json).toMatchObject({ name: "vitalik.eth", available: false, expiresAt: iso(EXPIRY) })
    const free = await tools.call("check_ens_availability", { name: "vitalik-fan-club.eth" })
    expect(free.json).toMatchObject({ name: "vitalik-fan-club.eth", available: true, expiresAt: null })
  })

  it("reports a name registered in ENSv2 as taken, with its ENSv2 expiry", async () => {
    state.client = ens({ v2: ["newname", "0x9885"] })
    for (const name of ["newname", "0x9885"]) {
      const res = await tools.call("check_ens_availability", { name })
      expect(res.json).toMatchObject({ name: `${name}.eth`, available: false, expiresAt: iso(EXPIRY_V2) })
    }
  })

  it("reports a name that expired in ENSv1 and was cleared there as available, without the placeholder expiry", async () => {
    state.client = ens({ cleared: ["oldname"] })
    const res = await tools.call("check_ens_availability", { name: "oldname" })
    expect(res.json).toMatchObject({ name: "oldname.eth", available: true, expiresAt: null })
  })

  it("reports an RPC failure as an error, never as an available name", async () => {
    state.client = fakeNode({ chainId: 1, contracts: {} }).client
    const res = await tools.call("check_ens_availability", { name: "somename" })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/^Error checking ENS availability/)
  })

  it("rejects subnames and names too short to register", async () => {
    state.client = ens({})
    const sub = await tools.call("check_ens_availability", { name: "wallet.vitalik.eth" })
    expect(sub.isError).toBe(true)
    const short = await tools.call("check_ens_availability", { name: "ab" })
    expect(short.json).toMatchObject({ available: false })
    expect(short.json.reason).toMatch(/3 characters/)
  })
})

describe("get_ens_name_details", () => {
  const details = async (name: string) => (await tools.call("get_ens_name_details", { name })).json

  it("reads the owner and resolver of an ENSv2 name from ENSv2", async () => {
    state.client = ens({ v2: ["nick"], owners: { "nick.eth": OWNER } })
    expect(await details("nick.eth")).toMatchObject({ isRegistered: true, details: { owner: OWNER, resolver: RESOLVER } })
  })

  it("reads a name that has not migrated, and names outside .eth, from the ENSv1 registry", async () => {
    state.client = ens({ v1: ["vitalik"], toV1: ["vitalik.eth", "sub.vitalik.eth"] })
    for (const name of ["vitalik.eth", "sub.vitalik.eth", "example.xyz"]) {
      expect(await details(name)).toMatchObject({ isRegistered: true, details: { owner: OWNER_V1, resolver: RESOLVER_V1 } })
    }
  })

  it("reads an emancipated subname that has not migrated with its parent from the ENSv1 registry", async () => {
    state.client = ens({ v2: ["nick"], owners: { "nick.eth": OWNER }, toV1: ["emancipated.nick.eth"] })
    expect(await details("emancipated.nick.eth")).toMatchObject({ isRegistered: true, details: { owner: OWNER_V1, resolver: RESOLVER_V1 } })
  })

  it("ignores ENSv1 records left behind under a migrated name", async () => {
    state.client = ens({ v2: ["nick"], owners: { "nick.eth": OWNER } })
    expect(await details("old.nick.eth")).toMatchObject({ isRegistered: false, details: { owner: zeroAddress } })
  })

  it("reports an RPC failure as an error", async () => {
    state.client = fakeNode({ chainId: 1, contracts: {} }).client
    const res = await tools.call("get_ens_name_details", { name: "nick.eth" })
    expect(res.isError).toBe(true)
  })
})
