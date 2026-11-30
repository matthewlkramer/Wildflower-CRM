import { Router, type IRouter,type Request,type Response } from "express";
import { auditActivityMutation,guardConnectorEdit,requireMutationActor,type MutationOrigin } from "../lib/activityMutations";
import { requireContactAccess,validateContactOwner } from "../lib/contactDetailAccess";
import { activityCommandResponse } from "../lib/chiefCommand";
import { db } from "@workspace/db";
import { emails } from "@workspace/db/schema";
import { and, count, desc, eq, getTableColumns, ne, sql, type SQL } from "drizzle-orm";
import {
  ListEmailsQueryParams,
  CreateEmailBody,
  UpdateEmailBody,
} from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import {
  asyncHandler,
  newId,
  notFound,
  parseOrBadRequest,
  parsePagination,
  paramId,
} from "../lib/helpers";
import { invalidateStaffDefaultSuppressionCache } from "../lib/emailMatcher";
import { queueContactHistoryBackfill } from "../lib/contactHistoryBackfill";

const router: IRouter = Router();
router.use(requireAuth);

// An email address is globally unique (case-insensitive) — enforced by the
// emails_email_lower_unique index. Surface the Postgres unique violation
// (SQLSTATE 23505) as a 409 instead of a 500.
function isUniqueViolation(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: string }).code === "23505"
  );
}

// A preferred address belongs to its contact owner, not to a particular
// editor. Use this for both the full dialog and the inline preference action.
function preferredSiblingWhere(row: typeof emails.$inferSelect): SQL {
  const owner = row.personId
    ? eq(emails.personId, row.personId)
    : row.organizationId
      ? eq(emails.organizationId, row.organizationId)
      : row.paymentIntermediaryId
        ? eq(emails.paymentIntermediaryId, row.paymentIntermediaryId)
        : eq(emails.householdId, row.householdId!);
  return and(owner, ne(emails.id, row.id))!;
}

type EmailTx=Parameters<Parameters<typeof db.transaction>[0]>[0];
async function lockEmailOwner(tx:EmailTx,row:Record<string,unknown>) {
  const key=["personId","organizationId","paymentIntermediaryId","householdId"].find(key=>row[key]);
  if(key) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`preferred-email:${key}:${row[key]}`}))`);
}
async function demotePreferredEmails(tx:EmailTx,req:Request,origin:MutationOrigin,row:typeof emails.$inferSelect,tool:string) {
  const siblings=await tx.select().from(emails)
    .where(and(preferredSiblingWhere(row),eq(emails.isPreferred,true))).for("update");
  const changed=await tx.update(emails).set({isPreferred:false,updatedAt:new Date()})
    .where(and(preferredSiblingWhere(row),eq(emails.isPreferred,true))).returning();
  for(const sibling of changed) {
    const before=siblings.find(prior=>prior.id===sibling.id);
    if(before) await auditActivityMutation(tx,req,origin,"email",before,sibling,undefined,tool);
  }
}

function historicalAttributionQueries(personId: string, emailAddress: string) {
  return [
    sql`
      UPDATE email_messages
      SET matched_person_ids =
        COALESCE(matched_person_ids, '{}') || ARRAY[${personId}]::text[]
      WHERE NOT (COALESCE(matched_person_ids, '{}') @> ARRAY[${personId}]::text[])
        AND (
          lower(COALESCE(from_email, '')) = lower(${emailAddress})
          OR EXISTS (
            SELECT 1 FROM unnest(
              COALESCE(to_emails, '{}') || COALESCE(cc_emails, '{}') || COALESCE(bcc_emails, '{}')
            ) AS addr WHERE lower(addr) = lower(${emailAddress})
          )
        )
    `,
    sql`
      UPDATE calendar_events
      SET matched_person_ids =
        COALESCE(matched_person_ids, '{}') || ARRAY[${personId}]::text[],
        updated_at = NOW()
      WHERE NOT (COALESCE(matched_person_ids, '{}') @> ARRAY[${personId}]::text[])
        AND (
          lower(COALESCE(organizer_email, '')) = lower(${emailAddress})
          OR EXISTS (
            SELECT 1 FROM unnest(COALESCE(attendee_emails, '{}')) AS addr
            WHERE lower(addr) = lower(${emailAddress})
          )
        )
    `,
  ];
}

router.get(
  "/emails",
  asyncHandler(async (req, res) => {
    const q = parseOrBadRequest(ListEmailsQueryParams, req.query, res);
    if (!q) return;
    const { limit, page, offset } = parsePagination(q);
    const filters: SQL[] = [];
    if (q.email)
      filters.push(sql`lower(${emails.email}) = lower(${q.email.trim()})`);
    if (q.personId) filters.push(eq(emails.personId, q.personId));

    if (q.organizationId)
      filters.push(eq(emails.organizationId, q.organizationId));
    if (q.paymentIntermediaryId)
      filters.push(eq(emails.paymentIntermediaryId, q.paymentIntermediaryId));
    if (q.householdId) filters.push(eq(emails.householdId, q.householdId));
    const where = filters.length ? and(...filters) : undefined;
    const [rows, [{ value: total } = { value: 0 }]] = await Promise.all([
      db
        .select({
          ...getTableColumns(emails),
          // An inbound exchange proves delivery. Preserve an explicit/hard-
          // bounce invalidation, but do not require staff to mark historical
          // correspondents valid one by one. Message privacy is unchanged.
          validity: sql<"valid" | "invalid" | "unknown">`CASE
            WHEN ${emails.validity} = 'unknown' AND EXISTS (
              SELECT 1 FROM email_messages m
              WHERE m.direction = 'received'
                AND lower(m.from_email) = lower(${emails.email})
            ) THEN 'valid'
            ELSE ${emails.validity}
          END`.as("validity"),
        })
        .from(emails)
        .where(where)
        .orderBy(desc(emails.createdAt))
        .limit(limit)
        .offset(offset),
      db.select({ value: count() }).from(emails).where(where),
    ]);
    res.json({ data: rows, pagination: { page, limit, total: Number(total) } });
  }),
);

export async function createEmailCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const body = parseOrBadRequest(CreateEmailBody, req.body, res);
    if (!body) return;
    if(!validateContactOwner(body,res))return;
    // Trim before storing so whitespace-padded input can't create a near-dup
    // that slips past the case-insensitive uniqueness rule.
    if (typeof body.email === "string") body.email = body.email.trim();
    try {
      const row = await db.transaction(async (tx) => {
        await requireMutationActor(tx,req,origin);
        if(origin==="chief-of-staff") {guardConnectorEdit(body);await requireContactAccess(tx,req,body);}
        await lockEmailOwner(tx,body);
        const [created] = await tx
          .insert(emails)
          .values({ id: newId(), ...body })
          .returning();
        if (created.isPreferred) {
          await demotePreferredEmails(tx,req,origin,created,"create_email");
        }
        // Re-attribute HISTORY: synced messages store matched_person_ids at
        // sync time, so messages that predate this link would never surface on
        // the person's activity feed. Keep this in the same transaction as the
        // email row so a failed history update cannot leave an un-linkable
        // partial record behind.
        if (created.personId && created.email) {
          for (const query of historicalAttributionQueries(
            created.personId,
            created.email,
          )) {
            await tx.execute(query);
          }
        }
        await auditActivityMutation(tx,req,origin,"email",undefined,created);
        return created;
      });
      // Adding/changing a person's email can change the staff-default
      // suppression set (an internal-domain address makes them staff). Bust
      // the cache only after the transaction commits.
      invalidateStaffDefaultSuppressionCache();
      if (row.personId && row.email) {
        queueContactHistoryBackfill({
          personId: row.personId,
          emailAddress: row.email,
        });
      }
      res.status(201).json(row);
    } catch (err) {
      if (isUniqueViolation(err)) {
        res.status(409).json({
          error: "conflict",
          message: `The email address "${body.email}" is already on file. An email can only be attached to one record.`,
        });
        return;
      }
      throw err;
    }
}
router.post("/emails",asyncHandler((req,res)=>activityCommandResponse(res,()=>createEmailCommand(req,res))));

export async function updateEmailCommand(req:Request,res:Response,origin:MutationOrigin="ui") {
    const body = parseOrBadRequest(UpdateEmailBody, req.body, res);
    if (!body) return;
    if (typeof body.email === "string") body.email = body.email.trim();
    try {
      const id = paramId(req);
      let previous:typeof emails.$inferSelect|undefined;
      const row = await db.transaction(async (tx) => {
        await requireMutationActor(tx,req,origin);
        const [owner]=await tx.select().from(emails).where(eq(emails.id,id));
        if(!owner)return undefined;
        await lockEmailOwner(tx,owner);
        [previous]=await tx.select().from(emails).where(eq(emails.id,id)).for("update");
        if(!previous)return undefined;
        if(origin==="chief-of-staff") {guardConnectorEdit(body,previous);await requireContactAccess(tx,req,previous);}
        const [updated] = await tx
          .update(emails)
          .set({ ...body, updatedAt: new Date() })
          .where(eq(emails.id, id))
          .returning();
        if (updated?.isPreferred) {
          await demotePreferredEmails(tx,req,origin,updated,"update_email");
        }
        if (updated?.personId && updated.email) {
          const changed =
            previous?.personId !== updated.personId ||
            previous?.email.trim().toLowerCase() !==
              updated.email.trim().toLowerCase();
          if (changed) {
            for (const query of historicalAttributionQueries(
              updated.personId,
              updated.email,
            )) {
              await tx.execute(query);
            }
          }
        }
        await auditActivityMutation(tx,req,origin,"email",previous,updated);
        return updated;
      });
      if (!row) return notFound(res, "email");
      invalidateStaffDefaultSuppressionCache();
      const historyChanged =
        !!row.personId &&
        (previous?.personId !== row.personId ||
          previous?.email.trim().toLowerCase() !==
            row.email.trim().toLowerCase());
      if (historyChanged && row.personId) {
        queueContactHistoryBackfill({
          personId: row.personId,
          emailAddress: row.email,
        });
      }
      res.json(row);
    } catch (err) {
      if (isUniqueViolation(err)) {
        res.status(409).json({
          error: "conflict",
          message: `The email address "${body.email}" is already on file. An email can only be attached to one record.`,
        });
        return;
      }
      throw err;
    }
}
router.patch("/emails/:id",asyncHandler((req,res)=>activityCommandResponse(res,()=>updateEmailCommand(req,res))));

router.delete(
  "/emails/:id",
  asyncHandler(async (req, res) => {
    await db.delete(emails).where(eq(emails.id, paramId(req)));
    invalidateStaffDefaultSuppressionCache();
    res.status(204).end();
  }),
);

export default router;
