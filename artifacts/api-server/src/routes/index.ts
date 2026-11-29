import fundraisingRouter from "./fundraising";
import { Router, type IRouter } from "express";
import healthRouter from "./health";
import flodeskChatgptMcpRouter from "./flodeskChatgptMcp";
import chiefOfStaffMcpRouter from "./chiefOfStaffMcp";
import conferenceResearchIntegrationRouter from "./conferenceResearchIntegration";
import zoomWebhookRouter from "./zoomWebhook";
import emailGatewayIntegrationRouter from "./emailGatewayIntegration";
import usersRouter from "./users";
import regionsRouter from "./regions";
import schoolsRouter from "./schools";
import lookupsRouter from "./lookups";
import entitiesRouter from "./entities";
import fiscalYearEntityGoalsRouter from "./fiscalYearEntityGoals";
import householdsRouter from "./households";
import paymentIntermediariesRouter from "./paymentIntermediaries";
import organizationsRouter from "./organizations";
import peopleRouter from "./people";
import peopleEntityRolesRouter from "./peopleEntityRoles";
import donorPaymentIntermediariesRouter from "./donorPaymentIntermediaries";
import donorRoutingRouter from "./donorRouting";
import givingRelationshipsRouter from "./givingRelationships";
import emailsRouter from "./emails";
import phoneNumbersRouter from "./phoneNumbers";
import addressesRouter from "./addresses";
import opportunitiesRouter from "./opportunitiesAndPledges";
import opportunityCommitmentsRouter from "./opportunityCommitments";
import fundraisingRecordActionsRouter from "./fundraisingRecordActions";
import pledgeAllocationsRouter from "./pledgeAllocations";
import pledgeExpectedPaymentsRouter from "./pledgeExpectedPayments";
import grantTermsRouter from "./grantTerms";
import giftsRouter from "./giftsAndPayments";
import giftAllocationsRouter from "./giftAllocations";
import analyticsRouter from "./analytics";
import interactionsRouter from "./interactions";
import googleOauthRouter from "./googleOauth";
import googleSyncRouter from "./googleSync";
import emailMessagesRouter from "./emailMessages";
import emailAttachmentsRouter from "./emailAttachments";
import calendarEventsRouter from "./calendarEvents";
import adminSyncRouter from "./adminSync";
import adminHealthRouter from "./adminHealth";
import adminMediaRouter from "./adminMedia";
import emailIntelAdminRouter from "./emailIntelAdmin";
import emailProposalsRouter from "./emailProposals";
import taskProposalsRouter from "./taskProposals";
import correspondentsRouter from "./correspondents";
import notesRouter from "./notes";
import mediaMentionsRouter from "./mediaMentions";
import tasksRouter from "./tasks";
import meetingNotesRouter from "./meetingNotes";
import opportunityFollowUpsRouter from "./opportunityFollowUps";
import savedViewsRouter from "./savedViews";
import storageRouter from "./storage";
import emailTrackingRouter from "./emailTracking";
import suppressionWindowsRouter from "./suppressionWindows";
import calendarMeetingFiltersRouter from "./calendarMeetingFiltersRoute";
import internalEmailDomainsRouter from "./internalEmailDomainsRoute";
import topPrioritiesRouter from "./topPriorities";
import quickbooksOauthRouter from "./quickbooksOauth";
import quickbooksRouter from "./quickbooks";
import quickbooksRulesRouter from "./quickbooksRules";
import revenueCodingRouter from "./revenueCoding";
import revenueExtractorRouter from "./revenueExtractor";
import stripeRouter from "./stripe";
import donorboxRouter from "./donorbox";
import grantLeadsRouter from "./grantLeads";
import auditLogRouter from "./auditLog";
import appFeedbackRouter from "./appFeedback";
import searchRouter from "./search";
import potentialDuplicatesRouter from "./potentialDuplicates";
import financialCorrectionsRouter from "./financialCorrections";
import cleanupQueueRouter from "./cleanupQueue";
import restrictionTextReviewRouter from "./restrictionTextReview";
import adminReassignRouter from "./adminReassign";
import reconciliationRouter from "./reconciliation";
import newsletterRouter from "./newsletter";
import newsletterPreferencesRouter from "./newsletterPreferences";
import tripPlansRouter from "./tripPlans";
import enrichmentRouter from "./enrichment";
import conferenceResearchRouter from "./conferenceResearch";
import conferencesRouter from "./conferences";

const router: IRouter = Router();

router.use(healthRouter);
// Machine-to-machine bearer authentication lives inside this router, so it
// must be mounted before the first sub-router that applies session auth at its
// module root.
router.use(flodeskChatgptMcpRouter);
// Dedicated bearer auth must run before session-authenticated subrouters.
router.use(chiefOfStaffMcpRouter);
router.use(conferenceResearchIntegrationRouter);
// Zoom authenticates with its own request signature (no user session), so it
// mounts with the other machine-to-machine routers, ahead of session auth.
router.use(zoomWebhookRouter);
router.use(emailGatewayIntegrationRouter);
// emailTrackingRouter mounts here (NOT at the bottom) on purpose. Several
// sub-routers below — usersRouter, regionsRouter, schoolsRouter, etc. —
// apply `router.use(requireAuth)` at module top, and Express runs that
// middleware for every request that walks through the sub-router whether
// or not one of its internal routes matches. Anything mounted after those
// routers is unreachable when unauthenticated. The Magio extension calls
// POST /email-tracking, GET /email-tracking/search|status, and the pixel
// endpoint anonymously from mail.google.com, so this router must be
// reachable before any auth-gated sub-router fires. Per-route requireAuth
// is still applied inside emailTrackingRouter for the CRM-facing reads.
router.use(emailTrackingRouter);
router.use(usersRouter);
router.use(regionsRouter);
router.use(schoolsRouter);
router.use(lookupsRouter);
router.use(entitiesRouter);
router.use(fiscalYearEntityGoalsRouter);
router.use(householdsRouter);
router.use(paymentIntermediariesRouter);
router.use(organizationsRouter);
router.use(peopleRouter);
router.use(peopleEntityRolesRouter);
router.use(donorPaymentIntermediariesRouter);
router.use(donorRoutingRouter);
router.use(givingRelationshipsRouter);
router.use(emailsRouter);
router.use(phoneNumbersRouter);
router.use(addressesRouter);
router.use(opportunityCommitmentsRouter);
router.use(fundraisingRecordActionsRouter);
router.use(opportunitiesRouter);
router.use(pledgeAllocationsRouter);
router.use(pledgeExpectedPaymentsRouter);
router.use(grantTermsRouter);
router.use(giftsRouter);
router.use(giftAllocationsRouter);
router.use(analyticsRouter);
router.use(interactionsRouter);
router.use(googleOauthRouter);
router.use(googleSyncRouter);
router.use(emailMessagesRouter);
router.use(emailAttachmentsRouter);
router.use(calendarEventsRouter);
router.use(adminSyncRouter);
router.use(adminHealthRouter);
router.use(adminMediaRouter);
router.use(emailIntelAdminRouter);
router.use(emailProposalsRouter);
router.use(taskProposalsRouter);
router.use(correspondentsRouter);
router.use(notesRouter);
router.use(mediaMentionsRouter);
router.use(tasksRouter);
router.use(meetingNotesRouter);
router.use(opportunityFollowUpsRouter);
router.use(fundraisingRouter);
router.use(savedViewsRouter);
router.use(storageRouter);
router.use(suppressionWindowsRouter);
router.use(calendarMeetingFiltersRouter);
router.use(internalEmailDomainsRouter);
router.use(topPrioritiesRouter);
router.use(quickbooksOauthRouter);
router.use(quickbooksRouter);
router.use(quickbooksRulesRouter);
router.use(revenueCodingRouter);
router.use(revenueExtractorRouter);
router.use(stripeRouter);
router.use(donorboxRouter);
router.use(grantLeadsRouter);
router.use(auditLogRouter);
router.use(appFeedbackRouter);
router.use(searchRouter);
router.use(potentialDuplicatesRouter);
router.use("/financial-corrections", financialCorrectionsRouter);
router.use(cleanupQueueRouter);
router.use(restrictionTextReviewRouter);
router.use(adminReassignRouter);
router.use(reconciliationRouter);
router.use(newsletterRouter);
router.use(newsletterPreferencesRouter);
router.use(tripPlansRouter);
router.use(enrichmentRouter);
// This router owns durable research routes that intentionally shadow the
// legacy draft-only research handler in conferencesRouter.
router.use(conferenceResearchRouter);
router.use(conferencesRouter);

export default router;
