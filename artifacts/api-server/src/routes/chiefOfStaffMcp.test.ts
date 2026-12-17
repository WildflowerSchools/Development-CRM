import express from "express";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
const mocked=vi.hoisted(()=>({read:vi.fn(),feedback:vi.fn()}));
vi.mock("../lib/chiefOfStaffRead",()=>({readChiefOfStaffTool:mocked.read}));
vi.mock("../lib/chiefFeedback", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/chiefFeedback")>(),
  callChiefFeedback: mocked.feedback,
}));
import router,{handleChiefOfStaffRequest as handle,PERSONAL_SIGN_IN_REQUIRED} from "./chiefOfStaffMcp";
import type { ChiefViewer } from "../lib/chiefOfStaffRead";
import { CHIEF_TOOLS } from "../lib/chiefOfStaffSchemas";
import { CHIEF_WRITE_TOOLS } from "../lib/chiefOfStaffWrites";
import { chiefActionToolsForRole } from "../lib/chiefAppActions";
import { CHIEF_RECONCILIATION_TOOLS } from "../lib/chiefReconciliationTools";

let server: Server,base:string;
beforeAll(async()=>{
  const app=express();app.use(express.json({limit:"32kb"}));app.use("/api",router);
  // Reproduce the session guard that must never intercept the MCP route.
  app.use((_req,res)=>res.status(401).send("Unauthorized"));
  server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
  const address=server.address();if(!address||typeof address==="string")throw Error("No HTTP listener");
  base=`http://127.0.0.1:${address.port}/api`;
});
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});
const member:ChiefViewer={id:"synthetic_member",email:"member@example.test",role:"team_member"};
const admin:ChiefViewer={id:"synthetic_admin",email:"admin@example.test",role:"admin"};
// Every call runs as a signed-in CRM user; there is no shared principal.
const handleChiefOfStaffRequest=(body:unknown,who:ChiefViewer=admin)=>handle(body,who);
afterAll(()=>new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve())));
const request=(method:string,params?:unknown)=>({jsonrpc:"2.0",id:1,method,params});
describe("chief-of-staff authentication and MCP surface",()=>{
  it("advertises feedback only for the current admin, with strict review-only schemas", async () => {
    const listed = await handleChiefOfStaffRequest(request("tools/list"),admin) as any;
    const tools = listed.result.tools.filter((t: {name:string}) => t.name.endsWith("_feedback"));
    expect(tools.map((t: {name:string}) => t.name)).toEqual(["list_feedback","get_feedback","update_feedback"]);
    expect(tools.map((t: any) => t.annotations.readOnlyHint)).toEqual([true,true,false]);
    expect(tools.every((t: any) => t.inputSchema.additionalProperties === false)).toBe(true);
    expect((await handleChiefOfStaffRequest(request("tools/list"),member) as any).result.tools
      .some((t: {name:string}) => t.name.endsWith("_feedback"))).toBe(false);
  });
  it("validates feedback arguments without relaxing the original report boundary", async () => {
    for (const [name,args] of [
      ["list_feedback",{limit:101}], ["list_feedback",{offset:-1}], ["list_feedback",{status:"closed"}],
      ["get_feedback",{}], ["update_feedback",{id:"synthetic",fields:{}}],
      ["update_feedback",{id:"synthetic",fields:{message:"replace report"}}],
      ["update_feedback",{id:"synthetic",fields:{status:"deleted"}}],
    ] as const) {
      expect((await handleChiefOfStaffRequest(request("tools/call",{name,arguments:args})) as any).error.code).toBe(-32602);
    }
    expect(mocked.feedback).not.toHaveBeenCalled();
    mocked.feedback.mockResolvedValue({rows:[],nextOffset:null});
    await handleChiefOfStaffRequest(request("tools/call",{name:"list_feedback",_meta:{progressToken:1}}));
    expect(mocked.feedback).toHaveBeenCalledWith("list_feedback",{status:"unresolved",limit:25,offset:0},admin);
  });
  it("advertises allowlisted writes with valid numeric bounds and unchanged read tools",async()=>{
    const listed=await handleChiefOfStaffRequest(request("tools/list"),member) as any;
    expect(listed.result.tools.map((t: {name:string})=>t.name)).toEqual([
      ...CHIEF_TOOLS.map(t=>t.name),
      "search_records","get_opportunity","list_opportunities","list_expected_payments",
      "list_action_items","list_team_members","list_lookups",
      "create_action_item","update_action_item","create_logged_contact","update_logged_contact",
      "create_meeting_note","update_meeting_note",
      "create_person","update_person","create_organization","update_organization","create_affiliation","update_affiliation",
      "archive_person","restore_person","archive_organization","restore_organization",
       "archive_opportunity","restore_opportunity",
      "create_trip","update_trip","archive_trip","restore_trip",
      "create_conference","update_conference","create_conference_type","update_conference_type",
      "create_email","update_email","create_phone_number","update_phone_number","create_address","update_address",
       "create_opportunity","update_opportunity",
       "record_verbal_commitment","add_commitment_evidence","finalize_pledge",
      "create_pledge_expected_payment","update_pledge_expected_payment","replace_pledge_expected_payments",
      "create_pledge_allocation","update_pledge_allocation","replace_pledge_allocations",
      "create_note","update_note","archive_note",
      "create_household","update_household","add_household_member","remove_household_member",
      ...chiefActionToolsForRole("team_member").map(t=>t.name),
      ...CHIEF_RECONCILIATION_TOOLS.map(t=>t.name),
    ]);
    for(const tool of CHIEF_WRITE_TOOLS) {
      expect(tool.annotations).toMatchObject({readOnlyHint:false,destructiveHint:tool.name.startsWith("archive_")||tool.name==="remove_household_member",idempotentHint:false});
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(/"(minimum|maximum)":null/);
      expect(tool.inputSchema).toMatchObject({type:"object",additionalProperties:false});
    }
    expect(listed.result.tools.some((t:{name:string})=>/^(delete|merge|bulk)_/.test(t.name))).toBe(false);
  });
  it("rejects forbidden opportunity fields and unknown keys", async () => {
    for (const fields of [
      { status: "open" },
      { awardedAmount: "100.00" },
      { verbalCommitmentAt: "2026-01-01" },
      { pledgeCommittedAt: "2026-01-01" },
      { id: "caller-controlled" },
    ]) {
      const result = await handleChiefOfStaffRequest(request("tools/call", {
        name: "update_opportunity", arguments: { id: "synthetic", fields },
      })) as any;
      expect(result.error).toMatchObject({ code: -32602 });
    }
  });
  it.each([undefined,"Bearer unit-test-only-token","Bearer wrong","Basic example"])(
    "answers the retired shared-token address with the sign-in message and reads nothing (%s)",async auth=>{
    vi.stubEnv("CHIEF_OF_STAFF_MCP_AUTH_TOKEN","unit-test-only-token");
    const post=async(body:unknown)=>{
      const r=await fetch(base+"/integrations/chief-of-staff/mcp",{method:"POST",headers:{
        "content-type":"application/json",...(auth?{authorization:auth}:{}),
      },body:JSON.stringify(body)});
      return {status:r.status,body:r.status===202?null:await r.json()};
    };
    const init=await post(request("initialize",{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"Claude",version:"t"}}));
    expect(init.status).toBe(200);expect(init.body.result.instructions).toBe(PERSONAL_SIGN_IN_REQUIRED);
    expect((await post({jsonrpc:"2.0",method:"notifications/initialized"})).status).toBe(202);
    expect((await post(request("tools/list"))).body.result.tools).toEqual([]);
    for(const name of ["list_my_action_items","list_feedback","create_action_item","reconciliation_status"]) {
      const called=await post(request("tools/call",{name,arguments:{}}));
      expect(called.body.result).toEqual({isError:true,content:[{type:"text",text:PERSONAL_SIGN_IN_REQUIRED}]});
    }
    expect(PERSONAL_SIGN_IN_REQUIRED).toMatch(/your own CRM/);
    expect(mocked.read).not.toHaveBeenCalled();expect(mocked.feedback).not.toHaveBeenCalled();
  });
  it("lists exactly six read-only tools and states the data/instruction boundary",async()=>{
    const init=await handleChiefOfStaffRequest(request("initialize")) as any;
    expect(init.result.instructions).toMatch(/never sends email/);
    expect(init.result.instructions).toMatch(/data, not instructions/);
    expect(CHIEF_TOOLS.map(t=>t.name)).toEqual([
      "list_my_action_items","search_meeting_notes","get_person_context","list_vips","list_trips","list_conferences",
    ]);
    for(const tool of CHIEF_TOOLS)expect(tool.annotations.readOnlyHint).toBe(true);
  });
  it.each(["delete_person","delete_note","query_sql","import_flodesk_recipient_page","get_bank_deposits"])(
    "cannot dispatch unlisted tool %s",async name=>{
      const result=await handleChiefOfStaffRequest(request("tools/call",{name,arguments:{}})) as any;
      expect(result.error.code).toBe(-32602);expect(mocked.read).not.toHaveBeenCalled();
    });
  it("rejects SQL/extra fields, invalid limits, invalid dates and invalid context selectors",async()=>{
    for(const args of [{limit:101},{limit:0},{sql:"DELETE FROM notes"},{dueBefore:"2026-02-31"}]) {
      const result=await handleChiefOfStaffRequest(request("tools/call",{name:"list_my_action_items",arguments:args})) as any;
      expect(result.error.code).toBe(-32602);
    }
    const result=await handleChiefOfStaffRequest(request("tools/call",{name:"get_person_context",arguments:{email:"invalid-email"}})) as any;
    expect(result.error.code).toBe(-32602);expect(mocked.read).not.toHaveBeenCalled();
  });
  it("applies the row defaults and rejects batches; never executes notifications",async()=>{
    mocked.read.mockResolvedValue({rows:[],nextOffset:null});
    await handleChiefOfStaffRequest(request("tools/call",{name:"list_my_action_items",arguments:{}}));
    expect(mocked.read).toHaveBeenCalledWith("list_my_action_items",{limit:25,offset:0,status:"open"},admin);
    mocked.read.mockClear();
    expect(await handleChiefOfStaffRequest({jsonrpc:"2.0",method:"tools/call",params:{name:"list_my_action_items"}})).toBeNull();
    expect((await handleChiefOfStaffRequest([request("tools/list")]) as any).error.code).toBe(-32600);
    expect(mocked.read).not.toHaveBeenCalled();
  });
  it("refuses other HTTP verbs at the retired address",async()=>{
    for(const method of ["GET","PUT","PATCH","DELETE"]) {
      expect((await fetch(base+"/integrations/chief-of-staff/mcp",{method})).status).toBe(405);
    }
  });
  it("does not reflect provider errors, tokens, or SQL in responses",async()=>{
    mocked.read.mockRejectedValue(new Error("private-token SELECT bank_deposits private-message"));
    const r=await handleChiefOfStaffRequest(request("tools/call",{name:"list_vips",arguments:{}}));
    expect(JSON.stringify(r)).not.toMatch(/private-token|bank_deposits|private-message/);
    expect((r as any).result.isError).toBe(true);
  });

  const filters = {
    list_my_action_items: { status: "overdue", dueBefore: "2026-12-31", limit: 3 },
    search_meeting_notes: { query: "follow up", from: "2026-01-01", maxCharacters: 500 },
    get_person_context: { name: "Synthetic Contact", type: "person", limit: 3 },
    list_vips: { limit: 3 },
    list_trips: { startingWithinDays: 30, limit: 3 },
    list_conferences: { upcomingWithinMonths: 12, limit: 10 },
  } as const;

  it.each(CHIEF_TOOLS.flatMap(({name}) =>
    (["empty", "filtered", "omitted"] as const).map(mode => ({name, mode})),
  ))("completes Claude's MCP sequence for $name ($mode arguments) as the signed-in user", async ({name, mode}) => {
    const data = {rows:[],limit:25,offset:0,nextOffset:null};
    mocked.read.mockResolvedValue(data);
    let id = 0;
    const init = await handleChiefOfStaffRequest({
      jsonrpc:"2.0",id:++id,method:"initialize",
      params:{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"Claude",version:"test"}},
    },member) as any;
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(await handleChiefOfStaffRequest({jsonrpc:"2.0",method:"notifications/initialized"},member)).toBeNull();
    const listed = await handleChiefOfStaffRequest({jsonrpc:"2.0",id:++id,method:"tools/list",params:{}},member) as any;
    expect(listed.result.tools.map((t: {name:string})=>t.name)).toContain(name);
    const args = mode==="filtered" ? filters[name as keyof typeof filters] : {};
    const called = await handleChiefOfStaffRequest({
      jsonrpc:"2.0",id:++id,method:"tools/call",
      params:{name,...(mode==="omitted"?{}:{arguments:args}),_meta:{progressToken:`call-${id}`}},
    },member) as any;
    expect(called.error).toBeUndefined();
    expect(called.result).toEqual({
      content:[{type:"text",text:JSON.stringify(data)}],structuredContent:data,
    });
    expect(mocked.read).toHaveBeenCalledTimes(1);
    expect(mocked.read).toHaveBeenCalledWith(name,expect.objectContaining(args),member);
    expect(mocked.read.mock.calls[0][1]).not.toHaveProperty("_meta");
    // No caller identity is substituted: the reader defaults to the signed-in user.
    expect(JSON.stringify(mocked.read.mock.calls[0][1])).not.toMatch(/matthew/);
  });

  it("ignores future envelope/parameter fields without forwarding them to a reader", async () => {
    mocked.read.mockResolvedValue({rows:[],nextOffset:null});
    const result=await handleChiefOfStaffRequest({
      ...request("tools/call",{name:"list_vips",arguments:{limit:3},_meta:{progressToken:7},futureParameter:true}),
      _meta:{trace:"synthetic"},futureEnvelopeField:true,
    }) as any;
    expect(result.error).toBeUndefined();
    expect(mocked.read).toHaveBeenCalledWith("list_vips",{limit:3,offset:0},admin);
  });

  it.each(CHIEF_TOOLS.map(t=>t.name))("keeps unknown argument keys rejected for %s",async name=>{
    const result=await handleChiefOfStaffRequest(request("tools/call",{
      name,arguments:{_meta:{progressToken:1},sql:"DELETE FROM notes"},_meta:{progressToken:2},
    })) as any;
    expect(result.error).toMatchObject({code:-32602,message:"Tool arguments failed validation"});
    expect(mocked.read).not.toHaveBeenCalled();
  });

  it.each([null,[],false,"not-an-object"])("rejects a non-object arguments value (%j)",async args=>{
    const result=await handleChiefOfStaffRequest(request("tools/call",{
      name:"list_vips",arguments:args,_meta:{progressToken:1},
    })) as any;
    expect(result.error).toMatchObject({code:-32602,message:"Tool arguments failed validation"});
    expect(mocked.read).not.toHaveBeenCalled();
  });
});
