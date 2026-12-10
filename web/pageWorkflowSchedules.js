// Workflows > Schedules: the recurring (cron) schedules of the OpenWorkflow
// engine. Lists them with their next run, and opens the schedule side panel
// (create, edit, pause/resume, delete) from the `schedule` query param, so
// back/forward and deep-links work like on the runs page.

import { isSchedulePaused, scheduleNextRun, startPolling, workflowTabs } from "./workflowUtils";
import "./workflowSchedulePanel";

const NAMESPACE = "default";
const PAGE_SIZES = [25, 50, 100];
const POLL_INTERVAL = 5000;
const SCHEDULE_QUERY_KEY = "schedule";

export function pageWorkflowSchedules(route) {
    app.store.title = "Workflow schedules";

    const data = store({
        schedules: [],
        // cursors of the adjacent pages, as returned with the current page
        prev: null,
        next: null,
        // the current page position -- at most one of after/before is set
        after: route.query.after?.[0] || "",
        before: route.query.after?.[0] ? "" : route.query.before?.[0] || "",
        pageSize: resolvePageSize(route.query.limit?.[0]),
        loading: false,
        // id of the schedule that a row's pause/resume button is updating
        togglingId: "",
        activeScheduleId: route.query[SCHEDULE_QUERY_KEY]?.[0] || "",
    });

    // per-instance request key, see pageWorkflows
    const listKey = "ow_schedules_" + app.utils.randomString(6);
    const base = `/api/ow/v1/${encodeURIComponent(NAMESPACE)}`;

    // (Re)loads the current page. `silent` is used by the background polling:
    // no loading state and no error toasts.
    async function loadSchedules(silent = false) {
        if (!silent) {
            data.loading = true;
        }
        try {
            const query = { limit: data.pageSize };
            if (data.after) {
                query.after = data.after;
            } else if (data.before) {
                query.before = data.before;
            }
            const res = await app.pb.send(`${base}/schedules`, { method: "GET", query, requestKey: listKey });
            const schedules = res.data || [];
            // skip the table rerender when a poll brought nothing new
            if (!silent || JSON.stringify(schedules) !== JSON.stringify(data.schedules)) {
                data.schedules = schedules;
            }
            data.prev = res.pagination?.prev || null;
            data.next = res.pagination?.next || null;
        } catch (err) {
            if (!err.isAbort && !silent) app.checkApiError(err);
        }
        if (!silent) {
            data.loading = false;
        }
    }

    function goToPage(after, before) {
        data.after = after || "";
        data.before = before || "";
        app.utils.replaceHashQueryParams({
            limit: data.pageSize === PAGE_SIZES[0] ? null : data.pageSize,
            after: data.after,
            before: data.before,
        });
        loadSchedules();
    }

    function replaceSchedule(schedule) {
        const i = data.schedules.findIndex((s) => s.id === schedule.id);
        if (i >= 0) {
            data.schedules[i] = schedule;
            data.schedules = data.schedules.slice(); // reassign to trigger reactivity
        }
    }

    async function togglePaused(schedule) {
        data.togglingId = schedule.id;
        try {
            const res = await app.pb.send(`${base}/schedules/${encodeURIComponent(schedule.id)}/pause`, {
                method: "POST",
                body: { paused: !isSchedulePaused(schedule) },
            });
            replaceSchedule(res.schedule);
        } catch (err) {
            app.checkApiError(err);
        }
        data.togglingId = "";
    }

    function openSchedulePanel(scheduleId) {
        app.modals.openWorkflowSchedule({
            namespace: NAMESPACE,
            scheduleId,
            onsave: (schedule) => {
                if (data.schedules.some((s) => s.id === schedule.id)) {
                    replaceSchedule(schedule);
                } else {
                    // a new schedule: reload, it is listed by its id
                    loadSchedules(true);
                }
            },
            ondelete: () => loadSchedules(true),
            onafterclose: () => {
                // only clear if this is still the active schedule
                if (scheduleId && data.activeScheduleId === scheduleId) {
                    data.activeScheduleId = "";
                }
            },
        });
    }

    // Drive the schedule side panel from the `schedule` query param.
    const watchers = [
        watch(
            () => data.activeScheduleId,
            (newVal, oldVal) => {
                if (newVal === oldVal) {
                    return;
                }

                app.utils.replaceHashQueryParams({ [SCHEDULE_QUERY_KEY]: data.activeScheduleId || null });
                if (!data.activeScheduleId) {
                    return;
                }

                // force-close any previously open panel before opening the next
                app.modals.close(null, true);
                openSchedulePanel(data.activeScheduleId);
            },
        ),
    ];

    loadSchedules();

    const stopPolling = startPolling(() => loadSchedules(true), POLL_INTERVAL);

    return t.div(
        {
            pbEvent: "pageWorkflowSchedules",
            className: "page page-workflows page-workflow-schedules",
            onunmount: () => {
                stopPolling();
                app.pb.cancelRequest(listKey);
                watchers.forEach((w) => w?.unwatch());
            },
        },
        t.div(
            { className: "page-content full-height" },
            t.header(
                { className: "page-header" },
                t.nav(
                    { className: "breadcrumbs" },
                    t.div({ className: "breadcrumb-item" }, "Workflows"),
                    t.div({ className: "breadcrumb-item" }, "Schedules"),
                ),
                t.div({ className: "flex-fill" }),
                t.button(
                    { type: "button", className: "btn secondary", onclick: () => loadSchedules() },
                    t.i({ className: "ri-refresh-line" }),
                    t.span({ className: "txt" }, "Refresh"),
                ),
                t.button(
                    { type: "button", className: "btn", onclick: () => openSchedulePanel("") },
                    t.i({ className: "ri-add-line" }),
                    t.span({ className: "txt" }, "New Schedule"),
                ),
            ),
            workflowTabs("schedules"),
            t.table(
                { className: "table" },
                t.thead(
                    {},
                    t.tr(
                        {},
                        t.th({}, "Schedule"),
                        t.th({}, "Status"),
                        t.th({}, "Workflow"),
                        t.th({}, "Cron"),
                        t.th({}, "Time zone"),
                        t.th({}, "Next run"),
                        t.th({}, ""),
                    ),
                ),
                t.tbody({}, () =>
                    data.schedules.length
                        ? data.schedules.map((schedule) => scheduleRow(schedule))
                        : t.tr(
                            {},
                            t.td(
                                { colSpan: 7 },
                                t.span(
                                    { className: "txt-hint" },
                                    data.loading
                                        ? "Loading..."
                                        : data.after || data.before
                                        ? "No schedules on this page."
                                        : "No schedules yet. Create one to run a workflow on a recurring schedule.",
                                ),
                            ),
                        )),
            ),
            () =>
                data.prev || data.next || data.pageSize !== PAGE_SIZES[0]
                    ? t.div(
                        { className: "ow-pagination" },
                        t.span(
                            { className: "txt-hint" },
                            () => `Showing ${data.schedules.length} schedule${data.schedules.length === 1 ? "" : "s"}`,
                        ),
                        t.div({ className: "flex-fill" }),
                        t.span({ className: "txt-hint" }, "Page size"),
                        t.div(
                            { className: "field ow-page-size" },
                            app.components.select({
                                options: PAGE_SIZES.map((size) => ({ value: size, label: "" + size })),
                                required: true,
                                value: () => data.pageSize,
                                onchange: (selected) => {
                                    const size = selected?.[0]?.value;
                                    if (size && size !== data.pageSize) {
                                        data.pageSize = resolvePageSize(size);
                                        goToPage();
                                    }
                                },
                            }),
                        ),
                        t.button(
                            {
                                type: "button",
                                className: "btn sm secondary",
                                disabled: () => !data.prev || data.loading,
                                onclick: () => goToPage(null, data.prev),
                            },
                            t.i({ className: "ri-arrow-left-s-line" }),
                            t.span({ className: "txt" }, "Previous"),
                        ),
                        t.button(
                            {
                                type: "button",
                                className: "btn sm secondary",
                                disabled: () => !data.next || data.loading,
                                onclick: () => goToPage(data.next, null),
                            },
                            t.span({ className: "txt" }, "Next"),
                            t.i({ className: "ri-arrow-right-s-line" }),
                        ),
                    )
                    : t.div({}),
            t.footer({ className: "page-footer" }, app.components.credits()),
        ),
    );

    function scheduleRow(schedule) {
        const paused = isSchedulePaused(schedule);
        return t.tr(
            { className: "ow-run-row", onclick: () => (data.activeScheduleId = schedule.id) },
            t.td({}, t.span({ className: "txt-mono" }, schedule.id)),
            t.td({}, t.span({ className: "label " + (paused ? "" : "success") }, paused ? "Paused" : "Active")),
            t.td({}, t.span({ className: "txt-mono" }, schedule.workflowName)),
            t.td({}, t.span({ className: "txt-mono" }, schedule.cron)),
            t.td({}, schedule.timezone),
            t.td(
                {},
                paused
                    ? t.span({ className: "txt-hint" }, "None while paused")
                    : t.span(
                        { title: "Local time: " + app.utils.toLocalDatetime(schedule.nextRunAt).replace(/\.\d+$/, "") },
                        scheduleNextRun(schedule),
                    ),
            ),
            t.td(
                { className: "ow-row-actions" },
                t.button(
                    {
                        type: "button",
                        className: () => "btn sm secondary" + (data.togglingId === schedule.id ? " loading" : ""),
                        disabled: () => !!data.togglingId,
                        onclick: (e) => {
                            e.stopPropagation();
                            togglePaused(schedule);
                        },
                    },
                    t.i({ className: paused ? "ri-play-line" : "ri-pause-line", ariaHidden: true }),
                    t.span({ className: "txt" }, paused ? "Resume" : "Pause"),
                ),
            ),
        );
    }
}

function resolvePageSize(limit) {
    limit = parseInt(limit, 10);
    return PAGE_SIZES.includes(limit) ? limit : PAGE_SIZES[0];
}
