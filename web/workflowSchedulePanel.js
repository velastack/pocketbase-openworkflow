// Schedule side panel for the Workflows > Schedules page: creates a recurring
// schedule, or shows and edits an existing one (with pause/resume and delete in
// the header menu). Follows the record-upsert side panel idiom, like the
// "New Run" panel.
//
// Fields match the OW dashboard schedule editor (Workflow Name, Schedule ID,
// Cron Expression, Time Zone, Input (JSON)). The server validates the cron
// expression and the time zone, and computes the next run.

import { fmtDate, isSchedulePaused, isValidStringifiedJSON, scheduleNextRun, startPolling } from "./workflowUtils";

const POLL_INTERVAL = 5000;

window.app = window.app || {};
window.app.modals = window.app.modals || {};

/**
 * Opens the schedule side panel.
 *
 * @param {Object}   [opts]
 * @param {string}   [opts.namespace="default"]
 * @param {string}   [opts.scheduleId]    the schedule to edit; empty to create one
 * @param {Function} [opts.onsave]        function(schedule) {}  // created, edited, paused or resumed
 * @param {Function} [opts.ondelete]      function(scheduleId) {}
 * @param {Function} [opts.onafterclose]  function(el) {}
 */
window.app.modals.openWorkflowSchedule = function(opts = {}) {
    app.store.errors = null; // reset

    const modal = workflowScheduleModal(opts);
    document.body.appendChild(modal);

    app.modals.open(modal);
};

function workflowScheduleModal(opts) {
    const namespace = opts.namespace || "default";
    const base = `/api/ow/v1/${encodeURIComponent(namespace)}/schedules`;
    const isNew = !opts.scheduleId;
    const uniqueId = "workflow_schedule_" + app.utils.randomString();
    const formId = uniqueId + "_form";
    const loadKey = uniqueId + "_load";

    let modal;
    let stopPolling = null;

    const data = store({
        loading: !isNew,
        // the schedule as stored; null while creating, or when it is gone
        schedule: null,
        workflowName: "",
        id: "",
        cron: isNew ? "0 9 * * 1-5" : "",
        timezone: isNew ? "UTC" : "",
        inputText: "",
        inputError: "",
        isSaving: false,
        // pausing, resuming or deleting
        isUpdating: false,
        get isBusy() {
            return data.isSaving || data.isUpdating;
        },
        get canSave() {
            return !data.isBusy
                && data.workflowName.trim() !== ""
                && data.cron.trim() !== ""
                && data.timezone.trim() !== "";
        },
    });

    // Whether a stored schedule is loaded, as a value that only changes when
    // that flips: the panel body and the footer depend on it, and reading
    // data.schedule there would rebuild the form each time a poll replaces it.
    const loaded = store({ value: false });
    const loadedWatcher = watch(() => !!data.schedule, (value) => {
        if (loaded.value !== value) {
            loaded.value = value;
        }
    });
    function hasSchedule() {
        return loaded.value;
    }

    function scheduleURL(id) {
        return `${base}/${encodeURIComponent(id)}`;
    }

    function fillForm(schedule) {
        data.workflowName = schedule.workflowName;
        data.id = schedule.id;
        data.cron = schedule.cron;
        data.timezone = schedule.timezone;
        data.inputText = schedule.input === null || schedule.input === undefined
            ? ""
            : JSON.stringify(schedule.input, null, 2);
        data.inputError = "";
    }

    async function load() {
        data.loading = true;
        try {
            const res = await app.pb.send(scheduleURL(opts.scheduleId), { method: "GET", requestKey: loadKey });
            data.schedule = res.schedule || null;
            if (data.schedule) {
                fillForm(data.schedule);
            }
        } catch (err) {
            if (!err.isAbort) app.checkApiError(err);
        }
        data.loading = false;
    }

    // Workers move the next run forward as they create the scheduled runs, so
    // keep the stored schedule fresh. The form is left alone.
    async function poll() {
        if (isNew || !data.schedule || data.isBusy) {
            return;
        }
        try {
            const res = await app.pb.send(scheduleURL(opts.scheduleId), { method: "GET", requestKey: loadKey });
            if (res.schedule && !data.isBusy && JSON.stringify(res.schedule) !== JSON.stringify(data.schedule)) {
                data.schedule = res.schedule;
            }
        } catch (_) {
            /* ignore - the next poll retries */
        }
    }

    async function save() {
        if (!data.canSave) {
            return;
        }

        const workflowName = data.workflowName.trim();
        const id = isNew ? data.id.trim() || workflowName : data.schedule.id;

        let input = null;
        const inputTrimmed = data.inputText.trim();
        if (inputTrimmed) {
            try {
                input = JSON.parse(inputTrimmed);
            } catch (_) {
                data.inputError = "Invalid JSON.";
                return;
            }
        }
        data.inputError = "";

        data.isSaving = true;
        try {
            // Saving is an upsert, so check that the ID is free (or still
            // there) first. Best-effort, as in the OW dashboard.
            const existing = (await app.pb.send(scheduleURL(id), { method: "GET" })).schedule;
            if (isNew && existing) {
                app.toasts.error(
                    `Schedule "${id}" already exists. Use a different Schedule ID or edit the existing schedule.`,
                );
                data.isSaving = false;
                return;
            }
            if (!isNew && !existing) {
                app.toasts.error("This schedule no longer exists.");
                data.isSaving = false;
                return;
            }

            const res = await app.pb.send(base, {
                method: "POST",
                body: { id, workflowName, input, cron: data.cron.trim(), timezone: data.timezone.trim() },
            });

            app.toasts.success(
                isNew ? `Successfully created schedule "${id}".` : `Successfully updated schedule "${id}".`,
                { key: "workflowSchedule" },
            );
            opts.onsave?.(res.schedule);

            data.isSaving = false;
            app.modals.close(modal, true);
        } catch (err) {
            if (!err?.isAbort) {
                data.isSaving = false;
                // "<reason>: invalid schedule: bad request." reads better the
                // other way around
                const invalid = /^(.+): invalid schedule: bad request\.?$/i.exec(err?.response?.message || "");
                if (invalid) {
                    app.toasts.error(`Invalid schedule: ${invalid[1]}.`);
                } else {
                    app.checkApiError(err);
                }
            }
        }
    }

    async function togglePaused() {
        if (!data.schedule || data.isBusy) {
            return;
        }
        data.isUpdating = true;
        try {
            const res = await app.pb.send(scheduleURL(data.schedule.id) + "/pause", {
                method: "POST",
                body: { paused: !isSchedulePaused(data.schedule) },
            });
            data.schedule = res.schedule;
            opts.onsave?.(res.schedule);
        } catch (err) {
            app.checkApiError(err);
        }
        data.isUpdating = false;
    }

    function deleteWithConfirm() {
        const id = data.schedule.id;
        app.modals.confirm(
            `Delete schedule "${id}" to stop its future runs? Existing runs are kept. `
                + "If the schedule is defined in code, remove it there too, or the next worker startup recreates it.",
            async () => {
                data.isUpdating = true;
                try {
                    await app.pb.send(scheduleURL(id), { method: "DELETE" });
                    app.toasts.success(`Successfully deleted schedule "${id}".`);
                    opts.ondelete?.(id);
                    data.isUpdating = false;
                    app.modals.close(modal, true);
                } catch (err) {
                    data.isUpdating = false;
                    app.checkApiError(err);
                }
            },
            null,
            { yesButton: "Delete schedule" },
        );
    }

    // text input; help text is a sibling of .field so it sits on the panel
    // background, matching the built-in fields
    function textField(label, key, help, attrs = {}) {
        const id = uniqueId + "_" + key;
        return t.div(
            { className: "ow-field" },
            t.div(
                { className: "field" },
                t.label({ htmlFor: id }, t.span({ className: "txt" }, label)),
                t.input({
                    id,
                    type: "text",
                    value: () => data[key],
                    oninput: (e) => (data[key] = e.target.value),
                    ...attrs,
                }),
            ),
            t.div({ className: "field-help" }, help),
        );
    }

    function metaItem(label, ...children) {
        return t.div(
            { className: "ow-meta-item" },
            t.span({ className: "ow-meta-label" }, label),
            ...children,
        );
    }

    // status and next run of the stored schedule (edit only)
    function overview() {
        const schedule = data.schedule;
        const paused = isSchedulePaused(schedule);
        return t.div(
            { className: "ow-detail-meta ow-schedule-overview" },
            metaItem(
                "Next run",
                paused
                    ? t.span({ className: "ow-meta-value txt-hint" }, "None while paused")
                    : t.span({ className: "ow-meta-value" }, scheduleNextRun(schedule)),
            ),
            metaItem(
                "Next run (local time)",
                t.span({ className: "ow-meta-value" }, paused ? "-" : localDatetime(schedule.nextRunAt)),
            ),
            metaItem("Created", t.span({ className: "ow-meta-value" }, localDatetime(schedule.createdAt))),
            metaItem("Updated", t.span({ className: "ow-meta-value" }, localDatetime(schedule.updatedAt))),
            t.div(
                { className: "ow-schedule-hint txt-hint" },
                paused
                    ? "Existing runs continue. Resume to create the next run at its scheduled time."
                    : "A running worker creates each scheduled run with the input below.",
            ),
        );
    }

    function form() {
        const timezonesId = uniqueId + "_timezones";
        return t.form(
            {
                id: formId,
                onsubmit: (e) => {
                    e.preventDefault();
                    save();
                },
            },
            t.div(
                { className: "grid", inert: () => data.isBusy },
                t.div(
                    { className: "col-12 col-sm-6" },
                    textField("Workflow Name", "workflowName", "A workflow registered with a worker.", {
                        required: true,
                        placeholder: "e.g. daily-report",
                        autofocus: isNew,
                    }),
                ),
                t.div(
                    { className: "col-12 col-sm-6" },
                    textField(
                        "Schedule ID",
                        "id",
                        isNew
                            ? "Defaults to the workflow name. Use a unique ID for each schedule of a workflow."
                            : "The ID cannot be changed.",
                        isNew ? { placeholder: "Defaults to the workflow name" } : { readOnly: true },
                    ),
                ),
                t.div(
                    { className: "col-12 col-sm-6" },
                    textField(
                        "Cron Expression",
                        "cron",
                        "Minute, hour, day of month, month, day of week. "
                            + "Seconds are an optional sixth field at the beginning.",
                        { required: true, placeholder: "0 9 * * 1-5", className: "txt-mono" },
                    ),
                ),
                t.div(
                    { className: "col-12 col-sm-6" },
                    textField("Time Zone", "timezone", "An IANA time zone, such as America/Chicago or UTC.", {
                        required: true,
                        placeholder: "America/Chicago",
                        "html-list": timezonesId,
                    }),
                    t.datalist({ id: timezonesId }, ...timeZones().map((zone) => t.option({ value: zone }))),
                ),
                t.div(
                    { className: "col-12" },
                    t.div(
                        { className: "ow-field" },
                        t.div(
                            { className: "field" },
                            t.label(
                                { htmlFor: uniqueId + "_input" },
                                t.span({ className: "txt" }, "Input (JSON)"),
                                t.span(
                                    {
                                        hidden: () => isValidStringifiedJSON(data.inputText.trim()),
                                        className: "json-state",
                                        ariaDescription: app.attrs.tooltip("Invalid JSON", "left"),
                                    },
                                    t.i({ className: "ri-error-warning-fill txt-danger", ariaHidden: true }),
                                ),
                                t.span(
                                    {
                                        hidden: () => !isValidStringifiedJSON(data.inputText.trim()),
                                        className: "json-state",
                                        ariaDescription: app.attrs.tooltip("Valid JSON", "left"),
                                    },
                                    t.i({ className: "ri-checkbox-circle-fill txt-success", ariaHidden: true }),
                                ),
                            ),
                            app.components.codeEditor({
                                language: "js",
                                id: uniqueId + "_input",
                                value: () => data.inputText,
                                oninput: (val) => {
                                    data.inputText = val;
                                    data.inputError = "";
                                },
                            }),
                            () => (data.inputError
                                ? t.div({ className: "help-block help-block-error" }, data.inputError)
                                : t.div({})),
                        ),
                        t.div({ className: "field-help" }, "Each scheduled run uses this input."),
                    ),
                ),
            ),
        );
    }

    function headerMenu() {
        const dropdownId = uniqueId + "_header_dropdown";
        const hide = (e) => e.target.closest(".dropdown").hidePopover();
        return [
            t.button(
                {
                    type: "button",
                    title: "More options",
                    className: () => `btn sm circle transparent ${data.isUpdating ? "loading" : ""}`,
                    disabled: () => data.isBusy,
                    "html-popovertarget": dropdownId,
                },
                t.i({ className: "ri-more-line", ariaHidden: true }),
            ),
            t.div(
                { id: dropdownId, className: "dropdown nowrap modal-header-dropdown", popover: "auto" },
                () => {
                    const paused = isSchedulePaused(data.schedule);
                    return t.button(
                        {
                            type: "button",
                            className: "dropdown-item",
                            onclick: (e) => {
                                hide(e);
                                togglePaused();
                            },
                        },
                        t.i({ className: paused ? "ri-play-line" : "ri-pause-line", ariaHidden: true }),
                        t.span({ className: "txt" }, paused ? "Resume schedule" : "Pause schedule"),
                    );
                },
                t.button(
                    {
                        type: "button",
                        className: "dropdown-item",
                        onclick: async (e) => {
                            hide(e);
                            // the runs list can filter by workflow name, not by schedule
                            const name = data.schedule.workflowName;
                            await app.modals.close(modal, true);
                            window.location.hash = "#/workflows?name=" + encodeURIComponent(name);
                        },
                    },
                    t.i({ className: "ri-flow-chart", ariaHidden: true }),
                    t.span({ className: "txt" }, "View workflow runs"),
                ),
                t.hr(),
                t.button(
                    {
                        type: "button",
                        className: "dropdown-item txt-danger",
                        onclick: (e) => {
                            hide(e);
                            deleteWithConfirm();
                        },
                    },
                    t.i({ className: "ri-delete-bin-7-line", ariaHidden: true }),
                    t.span({ className: "txt" }, "Delete"),
                ),
            ),
        ];
    }

    modal = t.div(
        {
            pbEvent: "workflowSchedulePanel",
            className: "modal workflow-schedule-panel",
            onbeforeopen: (el) => {
                if (!isNew) {
                    load();
                    stopPolling = startPolling(poll, POLL_INTERVAL);
                }
                return opts.onbeforeopen?.(el);
            },
            onafteropen: (el) => opts.onafteropen?.(el),
            onbeforeclose: (el) => opts.onbeforeclose?.(el),
            onafterclose: (el) => {
                stopPolling?.();
                loadedWatcher?.unwatch();
                app.pb.cancelRequest(loadKey);
                opts.onafterclose?.(el);
                el?.remove();
            },
        },
        t.header(
            { className: "modal-header ow-detail-header" },
            t.h5(
                { className: "modal-title" },
                isNew ? "New schedule" : t.span({ className: "txt-mono" }, opts.scheduleId),
            ),
            () => {
                if (!data.schedule) {
                    return t.span({});
                }
                const paused = isSchedulePaused(data.schedule);
                return t.span({ className: "label " + (paused ? "" : "success") }, paused ? "Paused" : "Active");
            },
            t.div({ className: "flex-fill" }),
            () => (data.schedule ? headerMenu() : t.span({})),
        ),
        t.div(
            { className: "modal-content" },
            () => {
                if (data.loading) {
                    return t.div({ className: "ow-detail-loading txt-hint" }, "Loading...");
                }
                if (!isNew && !hasSchedule()) {
                    return t.div(
                        { className: "alert alert-danger" },
                        "Schedule not found. It may have been deleted; its existing runs are on the Runs tab.",
                    );
                }
                return t.div(
                    { className: "ow-detail-body" },
                    () => (data.schedule ? overview() : t.div({})),
                    form(),
                );
            },
        ),
        t.footer(
            { className: "modal-footer" },
            t.button(
                {
                    type: "button",
                    className: "btn transparent m-r-auto",
                    disabled: () => data.isSaving,
                    onclick: () => app.modals.close(modal),
                },
                t.span({ className: "txt" }, "Close"),
            ),
            () =>
                isNew || hasSchedule()
                    ? t.button(
                        {
                            type: "submit",
                            "html-form": formId,
                            className: () => `btn expanded-lg ${data.isSaving ? "loading" : ""}`,
                            disabled: () => !data.canSave,
                        },
                        t.span({ className: "txt" }, isNew ? "Create" : "Save changes"),
                    )
                    : t.span({}),
        ),
    );

    return modal;
}

// Local datetime to the second: a schedule's times need no milliseconds.
function localDatetime(iso) {
    return fmtDate(iso).replace(/\.\d+$/, "");
}

let cachedTimeZones = null;

// IANA time zones for the Time Zone suggestions.
function timeZones() {
    if (!cachedTimeZones) {
        let zones = [];
        try {
            zones = Intl.supportedValuesOf("timeZone");
        } catch (_) {
            /* no suggestions */
        }
        cachedTimeZones = zones.includes("UTC") ? zones : ["UTC", ...zones];
    }
    return cachedTimeZones;
}
