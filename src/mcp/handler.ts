// Per-request MCP handler.
//
// Stateless mode: each authenticated request to /mcp creates a fresh
// McpServer + WebStandardStreamableHTTPServerTransport pair, registers
// the tool surface, and hands the Request to the transport. The
// per-request cost is modest (no DB connections to open; the JMAP
// session lookup is cached across requests via `makeLiveDeps`), and
// avoiding shared session state simplifies reasoning about token
// revocation — the userinfo answer (a 401, or the agent's access level)
// is what gates access, and it runs before we get here.

import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'

import packageJson from '../../package.json' with { type: 'json' }
import { type AccessLevel } from '../access/levels.ts'
import { restrictToAccess } from '../access/restrict.ts'
import { type RecordAgentActivity } from '../activity/record-agent-activity.ts'
import { makeFetchDownload } from '../attachments/download.ts'
import { type TicketStore } from '../attachments/tickets.ts'
import { type UploadTicketStore } from '../attachments/upload-tickets.ts'
import { type AuthContext } from '../auth/middleware.ts'
import { makeAccountTimeZoneResolver } from '../caldav/account-settings.ts'
import { type CalendarShareStore } from '../calendar-feeds/shares.ts'
import { type CustomDomainStore } from '../custom-domains/store.ts'
import { createIdempotencyStore } from '../drafts/idempotency.ts'
import { createSendGuard } from '../drafts/send-guard.ts'
import { type ImageProxyStore } from '../email-render/image-proxy.ts'
import { registerEmailViewerResource } from '../email-render/viewer-resource.ts'
import { createDeleteCodeStore } from '../files/delete-codes.ts'
import { createFilesClient } from '../files/webdav.ts'
import { type JmapLive } from '../jmap/index.ts'
import { type ServerMode } from '../mode.ts'
import { makeLiveApplyIo, makeMailRulesApplier } from '../rules/apply.ts'
import { makeLiveSieveIo, makeMailRulesStore } from '../rules/store.ts'
import { makeSaveToFolder, type SharedFolder } from '../shared-folder/save.ts'
import { registerAddEmailAddresses } from '../tools/add-email-addresses.ts'
import { registerApproveBookings } from '../tools/approve-bookings.ts'
import { registerArchiveEmails } from '../tools/archive-emails.ts'
import { registerAskBookerToReschedule } from '../tools/ask-booker-to-reschedule.ts'
import { type BookingAvailability, makeLiveDeps as makeBookingDeps } from '../tools/booking-common.ts'
import { makeLiveCalendarSharingDeps } from '../tools/calendar-share-common.ts'
import { registerCheckDomain } from '../tools/check-domain.ts'
import { makeLiveDeps as makeCompleteTasksDeps, registerCompleteTasks } from '../tools/complete-tasks.ts'
import { makeLiveDeps as makeContactWriteDeps } from '../tools/contact-common.ts'
import { makeAttendeeWriteThrough } from '../tools/contact-write-through.ts'
import { registerCopyFiles } from '../tools/copy-files.ts'
import { registerCreateBookingPages } from '../tools/create-booking-pages.ts'
import { makeLiveDeps as makeCreateCalendarDeps, registerCreateCalendar } from '../tools/create-calendar.ts'
import {
  makeLiveDeps as makeCreateCalendarEventDeps,
  registerCreateCalendarEvent,
} from '../tools/create-calendar-event.ts'
import { registerCreateContact } from '../tools/create-contact.ts'
import { type CreateDraftReplay, registerCreateDraft } from '../tools/create-draft.ts'
import { registerCreateFolder } from '../tools/create-folder.ts'
import { registerCreateMailRule } from '../tools/create-mail-rule.ts'
import { makeLiveDeps as makeCreateTaskDeps, registerCreateTask } from '../tools/create-task.ts'
import { defaultSenderFor } from '../tools/custom-domain-common.ts'
import { registerDeclineOrCancelBookings } from '../tools/decline-or-cancel-bookings.ts'
import { registerDeleteBookingPages } from '../tools/delete-booking-pages.ts'
import {
  makeLiveDeps as makeDeleteCalendarEventDeps,
  registerDeleteCalendarEvent,
  withActiveBookings,
} from '../tools/delete-calendar-event.ts'
import { registerDeleteContact } from '../tools/delete-contact.ts'
import { registerDeleteDraft } from '../tools/delete-draft.ts'
import { type DeleteBinding, registerDeleteFiles } from '../tools/delete-files.ts'
import { registerDeleteMailRule } from '../tools/delete-mail-rule.ts'
import { type FileDelivery } from '../tools/delivery.ts'
import { makeLiveDeps as makeDownloadAttachmentDeps, registerDownloadAttachment } from '../tools/download-attachment.ts'
import { makeLiveDeps as makeDownloadEmailDeps, registerDownloadEmail } from '../tools/download-email.ts'
import { registerDownloadFiles } from '../tools/download-files.ts'
import { makeLiveDeps as makeDraftDeps } from '../tools/draft-common.ts'
import { makeLiveDeps as makeFileEmailsDeps } from '../tools/file-emails-common.ts'
import { registerFindBookingTimes } from '../tools/find-booking-times.ts'
import { registerForwardMessage } from '../tools/forward-message.ts'
import { registerGetDraft } from '../tools/get-draft.ts'
import { makeLiveDeps as makeGetEmailDeps, registerGetEmail } from '../tools/get-email.ts'
import { makeLiveDeps as makeGetThreadDeps, registerGetThread } from '../tools/get-thread.ts'
import { registerListBookingPages } from '../tools/list-booking-pages.ts'
import { registerListBookings } from '../tools/list-bookings.ts'
import {
  makeLiveDeps as makeListCalendarEventsDeps,
  registerListCalendarEvents,
  withBookingMarkers,
} from '../tools/list-calendar-events.ts'
import { registerListCalendars } from '../tools/list-calendars.ts'
import { registerListDrafts } from '../tools/list-drafts.ts'
import { registerListFiles } from '../tools/list-files.ts'
import { registerListMailRules } from '../tools/list-mail-rules.ts'
import { makeLiveDeps as makeListTasksDeps, registerListTasks } from '../tools/list-tasks.ts'
import { registerListUpcomingBirthdays } from '../tools/list-upcoming-birthdays.ts'
import { type MailRuleToolDeps } from '../tools/mail-rule-common.ts'
import { registerMarkEmails } from '../tools/mark-emails.ts'
import { registerMergeContacts } from '../tools/merge-contacts.ts'
import { registerMoveBooking } from '../tools/move-booking.ts'
import {
  makeLiveDeps as makeMoveCalendarEventsDeps,
  registerMoveCalendarEvents,
} from '../tools/move-calendar-events.ts'
import { registerMoveEmails } from '../tools/move-emails.ts'
import { registerMoveFiles } from '../tools/move-files.ts'
import { makeLiveDeps as makePreviewEmailDeps, registerPreviewEmail } from '../tools/preview-email.ts'
import { registerPreviewMailRule } from '../tools/preview-mail-rule.ts'
import { registerReadFile } from '../tools/read-file.ts'
import { registerRemoveEmailAddresses } from '../tools/remove-email-addresses.ts'
import { registerRenameFile } from '../tools/rename-file.ts'
import { registerReplaceFile } from '../tools/replace-file.ts'
import { registerReplyToMessage } from '../tools/reply-to-message.ts'
import { makeLiveDeps as makeRespondToEventDeps, registerRespondToEvent } from '../tools/respond-to-event.ts'
import { makeLiveDeps as makeSaveAttachmentsDeps, registerSaveAttachments } from '../tools/save-attachments.ts'
import { registerSaveFile } from '../tools/save-file.ts'
import { makeLiveDeps as makeSearchContactsDeps, registerSearchContacts } from '../tools/search-contacts.ts'
import { makeLiveDeps as makeSearchEmailsDeps, registerSearchEmails } from '../tools/search-emails.ts'
import { registerSendDraft } from '../tools/send-draft.ts'
import { registerSetDefaultFrom } from '../tools/set-default-from.ts'
import { registerShareCalendar } from '../tools/share-calendar.ts'
import { registerStopSharingCalendar } from '../tools/stop-sharing-calendar.ts'
import { registerTrashEmails } from '../tools/trash-emails.ts'
import { makeLiveDeps as makeUnsubscribeDeps, registerUnsubscribeFromList } from '../tools/unsubscribe-from-list.ts'
import { registerUpdateBookingPages } from '../tools/update-booking-pages.ts'
import { registerUpdateBookingSchedule } from '../tools/update-booking-schedule.ts'
import { makeLiveDeps as makeUpdateCalendarDeps, registerUpdateCalendar } from '../tools/update-calendar.ts'
import {
  makeLiveDeps as makeUpdateCalendarEventDeps,
  registerUpdateCalendarEvent,
  withBookedMeetings,
} from '../tools/update-calendar-event.ts'
import { registerUpdateContact } from '../tools/update-contact.ts'
import { registerUpdateDraft } from '../tools/update-draft.ts'
import { registerUpdateMailRule } from '../tools/update-mail-rule.ts'
import { makeLiveDeps as makeUpdateTaskDeps, registerUpdateTask } from '../tools/update-task.ts'
import { makeLiveDeps as makeUpdateTaskListDeps, registerUpdateTaskList } from '../tools/update-task-list.ts'
import { makeLiveDeps as makeUploadAttachmentsDeps, registerUploadAttachments } from '../tools/upload-attachments.ts'
import { registerUploadFiles } from '../tools/upload-files.ts'
import { buildInstructions } from './instructions.ts'
import { instrumentToolLogging } from './tool-logging.ts'

export interface McpHandlerConfig {
  allowRemoteImages?: boolean
  // Whether the server offers booking pages to the account behind a
  // credential (booking-common.ts). createMcpHandler asks it per request and
  // offers the booking tools only on a yes; left out, they are never offered.
  bookingAvailable?: BookingAvailability
  // The calendar shares share_calendar, stop_sharing_calendar and
  // list_calendars work on; undefined without Auth's internal endpoints,
  // which leaves the two sharing tools out.
  calendarShares?: CalendarShareStore
  // The user's own domain and its addresses (custom-domains/store.ts);
  // undefined without Auth's internal endpoints, which leaves the four domain
  // tools out and sends from the login address when no sender is named.
  customDomains?: CustomDomainStore
  // Shared with /image-proxy/:token. Only used to mint links when enabled.
  imageTokens: ImageProxyStore
  // The multi-account gateway rewrites JSON-RPC envelopes.
  jsonResponse?: boolean
  // False when nothing serves the links the tools mint (self-hosted
  // MCP_LINKS off): the tools that would return one say so instead. True
  // when left out.
  links?: boolean
  // Shared with the /attachments/:token route (handler.ts) so a bearer's
  // JMAP session is resolved once, not once per surface.
  live: JmapLive
  // Hosted when left out. Self-hosted (src/self-hosted/) leaves out calendar
  // sharing, the agent-activity record and the attendee write-through into a
  // Collected address book, and words search_emails and the contact tools for
  // mail nobody classified (see mode.ts).
  mode?: ServerMode
  // Base URL the download tools mint links under.
  publicUrl: string
  // Called after each successful tool call, with the caller's user id.
  // Ignored in self-hosted mode, which records no activity.
  recordAgentActivity: RecordAgentActivity
  // A self-hosted server's shared folder (MCP_SHARED_DIR): the download tools
  // save files there instead of minting links.
  sharedFolder?: SharedFolder
  stalwartUrl: string
  // Shared with the /attachments/:token route: the tool mints, the route redeems.
  tickets: TicketStore
  // Shared with the /attachments/uploads/:token route: upload_attachments
  // mints, the route redeems.
  uploadTickets: UploadTicketStore
}

// The credential and identity one MCP server acts with: the hosted server
// builds it per request from the validated bearer (AuthContext); the
// self-hosted one builds it once from its settings. `access` is the level the
// agent was connected at: the server offers only that level's tools.
// `booking` says whether the account has booking pages: the booking tools
// are registered only then.
export type ServerContext = Pick<AuthContext, 'access' | 'principal' | 'token' | 'userId'> & { booking?: boolean }

// Builds a fresh McpServer with the tool surface of one context's access level. The
// deps behind it (JMAP session cache, replay cache, send guard) are built once
// and shared by every server the factory makes.
export const createMcpServerFactory = (cfg: McpHandlerConfig): ((ctx: ServerContext) => McpServer) => {
  const mode = cfg.mode ?? 'hosted'
  const selfHosted = mode === 'self-hosted'
  const calendarShares = selfHosted ? undefined : cfg.calendarShares
  const customDomains = selfHosted ? undefined : cfg.customDomains
  const recordAgentActivity: RecordAgentActivity = selfHosted ? () => Promise.resolve() : cfg.recordAgentActivity
  const jmapLive = cfg.live
  const searchEmailsDeps = makeSearchEmailsDeps(jmapLive)
  const getEmailDeps = makeGetEmailDeps(jmapLive)
  const getThreadDeps = makeGetThreadDeps(jmapLive)
  // Filing: archive/move/trash share one deps bundle and the request-cycle
  // JMAP session cache.
  const fileEmailsDeps = makeFileEmailsDeps(jmapLive)
  // How the file tools hand files over: links, or a shared folder, which wins.
  const links = cfg.links ?? true
  const delivery: FileDelivery = {
    links,
    ...(cfg.sharedFolder ? { saveToFolder: makeSaveToFolder(makeFetchDownload(jmapLive), cfg.sharedFolder) } : {}),
  }
  const downloadAttachmentDeps = makeDownloadAttachmentDeps(jmapLive, cfg.tickets, cfg.publicUrl, delivery)
  const downloadEmailDeps = makeDownloadEmailDeps(jmapLive, cfg.tickets, cfg.publicUrl, delivery)
  const uploadAttachmentsDeps = makeUploadAttachmentsDeps(jmapLive, cfg.uploadTickets, cfg.publicUrl, links)
  const unsubscribeDeps = makeUnsubscribeDeps(jmapLive)
  const previewEmailDeps = makePreviewEmailDeps(
    jmapLive,
    cfg.tickets,
    cfg.allowRemoteImages ? cfg.imageTokens : undefined,
    cfg.publicUrl,
    links
  )
  // CalDAV tools discover against the same Stalwart base; tsdav follows
  // /.well-known/caldav to /dav/cal.
  const caldavCfg = { serverUrl: cfg.stalwartUrl }
  // One resolver (one per-token zone cache) shared by create + update and list_tasks, so a
  // create→update in quick succession reuses the cached AccountSettings read
  // instead of paying the JMAP round-trip twice.
  const resolveTimeZone = makeAccountTimeZoneResolver({ serverUrl: cfg.stalwartUrl })
  // Mail rules persist as one generated Sieve script in the user's Stalwart
  // account; the existing-mail applier runs the explicit backfills. Both
  // share the request-cycle JMAP session cache.
  const mailRuleDeps: MailRuleToolDeps = {
    applier: makeMailRulesApplier(makeLiveApplyIo(jmapLive)),
    store: makeMailRulesStore(makeLiveSieveIo(jmapLive)),
  }
  // list_calendars and the two sharing tools: the calendars over CalDAV, the
  // shares through Auth, and the base URL a share's link is minted under.
  const calendarSharingDeps = makeLiveCalendarSharingDeps(caldavCfg, cfg.publicUrl, calendarShares)
  const createCalendarDeps = makeCreateCalendarDeps(caldavCfg)
  const updateCalendarDeps = makeUpdateCalendarDeps(caldavCfg)
  const listCalendarEventsDeps = makeListCalendarEventsDeps(caldavCfg)
  const bookingDeps = makeBookingDeps(jmapLive, resolveTimeZone)
  const listCalendarEventsWithBookings = withBookingMarkers(listCalendarEventsDeps, bookingDeps)
  const listTasksDeps = makeListTasksDeps(caldavCfg, resolveTimeZone, jmapLive)
  const createTaskDeps = makeCreateTaskDeps(caldavCfg, resolveTimeZone, jmapLive)
  const completeTasksDeps = makeCompleteTasksDeps(caldavCfg, resolveTimeZone)
  const updateTaskDeps = makeUpdateTaskDeps(caldavCfg, resolveTimeZone)
  const updateTaskListDeps = makeUpdateTaskListDeps(caldavCfg)
  // Contact write-through: scheduling actions upsert their attendees into
  // the collected address book (the Robin case) — shared across the three
  // event tools so they fold through one code path. Off self-hosted: it would
  // create a "Collected" book in someone's own Stalwart that their phone then
  // syncs.
  const collectAttendees = selfHosted ? undefined : makeAttendeeWriteThrough(jmapLive)
  const createCalendarEventDeps = makeCreateCalendarEventDeps(caldavCfg, resolveTimeZone, collectAttendees)
  const updateCalendarEventDeps = makeUpdateCalendarEventDeps(caldavCfg, resolveTimeZone, collectAttendees)
  const updateCalendarEventWithBookings = withBookedMeetings(updateCalendarEventDeps, bookingDeps)
  const deleteCalendarEventDeps = makeDeleteCalendarEventDeps(caldavCfg)
  const deleteCalendarEventWithBookings = withActiveBookings(deleteCalendarEventDeps, bookingDeps)
  const moveCalendarEventsDeps = makeMoveCalendarEventsDeps(caldavCfg)
  const respondToEventDeps = makeRespondToEventDeps(caldavCfg, collectAttendees)
  const searchContactsDeps = makeSearchContactsDeps(jmapLive, caldavCfg)
  // The write side of the address book. Same JMAP session cache as the read
  // side; separate deps bundle because no writer hydrates subjects or titles.
  const contactWriteDeps = makeContactWriteDeps(jmapLive)
  // Composition: one deps bundle for the whole draft/send surface (they share
  // every seam), plus one process-lifetime replay cache so a client that
  // retries a send whose response it never saw gets the first answer back
  // instead of a second delivery.
  const composeReplays = createIdempotencyStore<string>()
  // create_draft records the draft it staged too, so a repeat can check that
  // draft still waits in Drafts before replaying.
  const draftReplays = createIdempotencyStore<CreateDraftReplay>()
  // Reserves a draft while its send is in flight, so a client that retries
  // before the first call answers can't deliver a second copy.
  const sendGuard = createSendGuard()
  // The user's file storage over WebDAV on the same Stalwart; one client, so
  // each credential's file root is looked up once.
  const files = createFilesClient({ serverUrl: cfg.stalwartUrl })
  // The draft tools read an attachment given by `path` from the same storage.
  const draftDeps = makeDraftDeps(jmapLive, files)
  const saveAttachmentsDeps = makeSaveAttachmentsDeps(jmapLive, files)
  const downloadFilesDeps = { delivery, files, mintTicket: cfg.tickets.mint, publicUrl: cfg.publicUrl }
  // upload_files and replace_file mint into the same upload ticket store as
  // upload_attachments; the /attachments/uploads/:token route redeems both.
  const fileUploadDeps = { files, links, mintUploadTicket: cfg.uploadTickets.mint, publicUrl: cfg.publicUrl }
  // delete_files' confirmation codes, minted by its preview: one store for
  // every server this factory makes, so a confirming request finds them.
  const deleteFilesDeps = { codes: createDeleteCodeStore<DeleteBinding>(), files }

  const instructionsByKey = new Map<string, string>()
  const instructionsFor = (level: AccessLevel, booking: boolean): string => {
    const key = `${level}:${booking}`
    let text = instructionsByKey.get(key)
    if (text === undefined) {
      text = buildInstructions({
        booking,
        domains: customDomains !== undefined,
        level,
        mode,
        sharedFolder: cfg.sharedFolder !== undefined,
        sharing: calendarShares !== undefined,
      })
      instructionsByKey.set(key, text)
    }
    return text
  }

  return (ctx) => {
    // The composition tools send from the user's chosen default sending
    // address when no sender is named.
    const drafts = customDomains
      ? { ...draftDeps, defaultSender: () => defaultSenderFor(customDomains, ctx.userId) }
      : draftDeps
    const server = new McpServer(
      {
        name: 'langmail-mcp',
        // semantic-release bumps package.json; the package bundle inlines it.
        version: packageJson.version,
      },
      { instructions: instructionsFor(ctx.access, ctx.booking === true) }
    )
    // Before any registerTool call, and before the logging wrapper: a tool
    // outside the level is never registered, and a call to one is refused.
    restrictToAccess(server, ctx.access, mode)
    // Before any registerTool call — the wrapper only covers later registrations.
    instrumentToolLogging(server, () => recordAgentActivity(ctx.userId))
    registerSearchEmails(server, searchEmailsDeps, () => ctx.token, mode)
    registerGetEmail(server, getEmailDeps, () => ctx.token)
    registerPreviewEmail(server, previewEmailDeps, () => ctx.token)
    // The tool's UI template (SEP-1865). Registering it also turns on the
    // `resources` capability for this per-request server.
    registerEmailViewerResource(server, cfg.publicUrl, links)
    registerGetThread(server, getThreadDeps, () => ctx.token)
    registerArchiveEmails(server, fileEmailsDeps, () => ctx.token)
    registerMoveEmails(server, fileEmailsDeps, () => ctx.token)
    registerTrashEmails(server, fileEmailsDeps, () => ctx.token)
    registerMarkEmails(server, fileEmailsDeps, () => ctx.token)
    registerUnsubscribeFromList(server, unsubscribeDeps, () => ctx.token)
    registerDownloadAttachment(server, downloadAttachmentDeps, () => ctx.token)
    registerDownloadEmail(server, downloadEmailDeps, () => ctx.token)
    registerUploadAttachments(server, uploadAttachmentsDeps, () => ctx.token)
    registerPreviewMailRule(server, mailRuleDeps, () => ctx.token)
    registerCreateMailRule(server, mailRuleDeps, () => ctx.token, ctx.access)
    registerListMailRules(server, mailRuleDeps, () => ctx.token)
    registerUpdateMailRule(server, mailRuleDeps, () => ctx.token, ctx.access, mode)
    registerDeleteMailRule(server, mailRuleDeps, () => ctx.token)
    registerListCalendars(
      server,
      calendarSharingDeps,
      () => ctx.token,
      () => ctx.userId
    )
    if (calendarShares) {
      registerShareCalendar(
        server,
        calendarSharingDeps,
        { drafts, guard: sendGuard },
        () => ctx.token,
        () => ctx.userId,
        () => ctx.principal
      )
      registerStopSharingCalendar(
        server,
        calendarSharingDeps,
        () => ctx.token,
        () => ctx.userId
      )
    }
    if (customDomains) {
      registerAddEmailAddresses(server, customDomains, () => ctx.userId)
      registerCheckDomain(server, customDomains, () => ctx.userId)
      registerSetDefaultFrom(
        server,
        customDomains,
        () => ctx.userId,
        () => ctx.principal
      )
      registerRemoveEmailAddresses(server, customDomains, () => ctx.userId)
    }
    registerCreateCalendar(server, createCalendarDeps, () => ctx.token)
    registerUpdateCalendar(server, updateCalendarDeps, () => ctx.token)
    registerListCalendarEvents(
      server,
      ctx.booking ? listCalendarEventsWithBookings : listCalendarEventsDeps,
      () => ctx.token
    )
    if (ctx.booking) {
      registerListBookingPages(server, bookingDeps, () => ctx.token)
      registerListBookings(server, bookingDeps, () => ctx.token)
      registerApproveBookings(server, bookingDeps, () => ctx.token)
      registerDeclineOrCancelBookings(server, bookingDeps, () => ctx.token)
      registerFindBookingTimes(server, bookingDeps, () => ctx.token)
      registerMoveBooking(server, bookingDeps, () => ctx.token)
      registerAskBookerToReschedule(server, bookingDeps, () => ctx.token)
      registerCreateBookingPages(server, bookingDeps, () => ctx.token)
      registerUpdateBookingPages(server, bookingDeps, () => ctx.token)
      registerUpdateBookingSchedule(server, bookingDeps, () => ctx.token)
      registerDeleteBookingPages(server, bookingDeps, () => ctx.token)
    }
    registerCreateCalendarEvent(server, createCalendarEventDeps, () => ctx.token, ctx.access)
    registerUpdateCalendarEvent(
      server,
      ctx.booking ? updateCalendarEventWithBookings : updateCalendarEventDeps,
      () => ctx.token,
      ctx.access,
      mode
    )
    registerDeleteCalendarEvent(
      server,
      ctx.booking ? deleteCalendarEventWithBookings : deleteCalendarEventDeps,
      () => ctx.token,
      ctx.access,
      mode
    )
    registerMoveCalendarEvents(server, moveCalendarEventsDeps, () => ctx.token)
    registerRespondToEvent(server, respondToEventDeps, () => ctx.token, ctx.booking === true)
    registerListTasks(server, listTasksDeps, () => ctx.token)
    registerCreateTask(server, createTaskDeps, () => ctx.token)
    registerCompleteTasks(server, completeTasksDeps, () => ctx.token)
    registerUpdateTask(server, updateTaskDeps, () => ctx.token)
    registerUpdateTaskList(server, updateTaskListDeps, () => ctx.token)
    registerSearchContacts(server, searchContactsDeps, () => ctx.token, mode)
    // Reads through the write bundle (query + get) plus the account zone the
    // calendar tools share, so "today" is the user's day.
    registerListUpcomingBirthdays(server, { ...contactWriteDeps, resolveTimeZone }, () => ctx.token)
    registerCreateContact(server, contactWriteDeps, () => ctx.token, mode)
    registerUpdateContact(server, contactWriteDeps, () => ctx.token)
    registerDeleteContact(server, contactWriteDeps, () => ctx.token, mode)
    // Writes through the write bundle, then renders the result with the read
    // side's subject and title lookups.
    registerMergeContacts(server, { ...searchContactsDeps, ...contactWriteDeps }, () => ctx.token, mode)
    registerListFiles(server, { files }, () => ctx.token)
    registerReadFile(server, { files }, () => ctx.token)
    registerDownloadFiles(server, downloadFilesDeps, () => ctx.token)
    registerSaveFile(server, { files }, () => ctx.token)
    registerUploadFiles(server, fileUploadDeps, () => ctx.token)
    registerCreateFolder(server, { files }, () => ctx.token)
    registerReplaceFile(server, fileUploadDeps, () => ctx.token)
    registerMoveFiles(server, { files }, () => ctx.token)
    registerCopyFiles(server, { files }, () => ctx.token)
    registerSaveAttachments(server, saveAttachmentsDeps, () => ctx.token)
    registerRenameFile(server, { files }, () => ctx.token)
    registerDeleteFiles(server, deleteFilesDeps, () => ({ principal: ctx.principal, token: ctx.token }))
    registerCreateDraft(
      server,
      drafts,
      draftReplays,
      () => ctx.token,
      () => ctx.principal
    )
    registerGetDraft(server, drafts, () => ctx.token)
    registerListDrafts(server, drafts, () => ctx.token)
    registerUpdateDraft(
      server,
      drafts,
      () => ctx.token,
      () => ctx.principal
    )
    registerSendDraft(
      server,
      drafts,
      composeReplays,
      sendGuard,
      () => ctx.token,
      () => ctx.principal
    )
    registerDeleteDraft(
      server,
      drafts,
      sendGuard,
      () => ctx.token,
      () => ctx.principal
    )
    registerReplyToMessage(
      server,
      drafts,
      composeReplays,
      sendGuard,
      () => ctx.token,
      () => ctx.principal
    )
    registerForwardMessage(
      server,
      drafts,
      composeReplays,
      sendGuard,
      () => ctx.token,
      () => ctx.principal
    )
    return server
  }
}

export const createMcpHandler = (cfg: McpHandlerConfig): ((req: Request, ctx: AuthContext) => Promise<Response>) => {
  const serve = serveOverHttp(createMcpServerFactory(cfg), cfg.jsonResponse)
  const { bookingAvailable } = cfg
  return async (req, ctx) =>
    serve(req, { ...ctx, booking: bookingAvailable ? await bookingAvailable(ctx.token) : false })
}

// The Streamable HTTP side of createMcpHandler, for a caller that builds its
// servers itself (self-hosted/unconfigured.ts).
export const serveOverHttp = (
  buildServer: (ctx: AuthContext & Pick<ServerContext, 'booking'>) => McpServer,
  jsonResponse = false
): ((req: Request, ctx: AuthContext & Pick<ServerContext, 'booking'>) => Promise<Response>) => {
  return async (req, ctx) => {
    const server = buildServer(ctx)

    // Stateless mode (sessionIdGenerator omitted). Each request stands
    // alone — initialize, tool call, and shutdown happen within the
    // same HTTP exchange. Avoids needing a per-session transport map.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: jsonResponse })
    await server.connect(transport)

    return transport.handleRequest(req, {
      authInfo: {
        clientId: 'langmail-mcp',
        extra: { principal: ctx.principal },
        scopes: [],
        token: ctx.token,
      },
    })
  }
}
