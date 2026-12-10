import { z } from "zod";
import { people,organizations,opportunitiesAndPledges } from "@workspace/db/schema";
import { archiveOne,unarchiveOne } from "./archive";
import type { ChiefCommand } from "./chiefCommand";

const schema=z.object({id:z.string().trim().min(1).max(300)}).strict();
export const archiveSchemas={
  archive_person:schema,restore_person:schema,
  archive_organization:schema,restore_organization:schema,
  archive_opportunity:schema,restore_opportunity:schema,
};
const archivePerson:ChiefCommand=(req,res,origin)=>archiveOne(req,res,{entity:"person",table:people,origin});
const restorePerson:ChiefCommand=(req,res,origin)=>unarchiveOne(req,res,{entity:"person",table:people,origin});
const archiveOrganization:ChiefCommand=(req,res,origin)=>archiveOne(req,res,{entity:"organization",table:organizations,origin});
const restoreOrganization:ChiefCommand=(req,res,origin)=>unarchiveOne(req,res,{entity:"organization",table:organizations,origin});
const archiveOpportunity:ChiefCommand=(req,res,origin)=>archiveOne(req,res,{entity:"opportunity",table:opportunitiesAndPledges,origin});
const restoreOpportunity:ChiefCommand=(req,res,origin)=>unarchiveOne(req,res,{entity:"opportunity",table:opportunitiesAndPledges,origin});
export const archiveCommands={
  archive_person:{command:archivePerson,entityType:"person",collection:"people",page:"individuals"},
  restore_person:{command:restorePerson,entityType:"person",collection:"people",page:"individuals"},
  archive_organization:{command:archiveOrganization,entityType:"organization",collection:"organizations",page:"organizations"},
  restore_organization:{command:restoreOrganization,entityType:"organization",collection:"organizations",page:"organizations"},
  archive_opportunity:{command:archiveOpportunity,entityType:"opportunity",collection:"opportunities-and-pledges",page:"opportunities"},
  restore_opportunity:{command:restoreOpportunity,entityType:"opportunity",collection:"opportunities-and-pledges",page:"opportunities"},
};
