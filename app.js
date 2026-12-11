// Supabase browser SDK 2.119.0, vendored with its MIT license.
const cloud = window.supabase.createClient(
  "https://fgomaujsdblpzxhnnqrg.supabase.co",
  "sb_publishable_JOUqLZDnfGu_yCa6k6FVDQ_AYwpr72i",
  { auth: { storageKey: "pm04.supabase.session" } }
);
const cacheKey = "pm04.workspace";
const projectOrder = ["sample", "empty"];
const touchLayout = matchMedia("(hover: none)");
const $ = (id) => document.getElementById(id);
const saved = JSON.parse(localStorage.getItem(cacheKey) || "null");
let workspace = saved?.workspace || {
  title: "",
  projects: {
    sample: {
      title: "Website launch",
      tasks: {
        brief: { name: "Draft the project brief", due: "2026-12-02", complete: true, description: "Summarize the goals, scope, and timeline.", notes: {}, urls: {} },
        review: { name: "Review the homepage", due: "2026-12-09", complete: false, description: "", notes: {}, urls: {} },
        publish: { name: "Publish the website", due: "2026-12-16", complete: false, description: "", notes: {}, urls: {} }
      }
    },
    empty: { title: "", tasks: {} }
  }
};
let pending = saved?.pending || [];
let userId = null;
let syncProblem = false;
let sessionReady = false;
let syncing = false;
let syncAgain = false;
let syncTimer;
let workspaceChannel;
let lastRevision = 0;
let realtimeReady = false;
let lastSyncAttempt = 0;
let needsRender = false;
let draggedTask;
let projectScroll = 0;
let ganttViewportWidth = 0;
const taskDrafts = new Map();

function blankProject() {
  return { title: "", tasks: {} };
}

function isBlankProject(project) {
  return !project.title.trim() && !project.description?.trim() &&
    ![project.tasks, project.notes, project.urls].some((entries) => entries && Object.keys(entries).length);
}

function orderedProjectIds(target) {
  const ids = Object.keys(target.projects);
  const additional = ids.filter((id) => !projectOrder.includes(id))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  return [...new Set([...(target.projectOrder || []), ...projectOrder, ...additional])]
    .filter((id) => Object.hasOwn(target.projects, id));
}

function projectEntries(target, archive = false) {
  const ids = orderedProjectIds(target);
  const entries = ids.map((id) => [id, target.projects[id]]);
  if (archive) {
    return entries.flatMap(([id, project]) => {
      if (project.archived) return [[id, project]];
      const tasks = Object.fromEntries(Object.entries(project.tasks).filter(([, task]) => task.archived));
      return Object.keys(tasks).length ? [[id, { ...project, tasks }]] : [];
    });
  }
  const active = entries.filter(([, project]) => !project.archived);
  const lastUsed = active.findLastIndex(([, project]) => !isBlankProject(project));
  const visible = active.slice(0, lastUsed + 2).map(([id, project]) => [id, {
    ...project, tasks: Object.fromEntries(Object.entries(project.tasks).filter(([, task]) => !task.archived))
  }]);
  if (lastUsed + 1 < active.length) return visible;
  const lastNumber = [...ids, ...(target.deletedProjects || [])]
    .reduce((max, id) => Math.max(max, Number(/^project-(\d+)$/.exec(id)?.[1]) || 0), projectOrder.length);
  return [...visible, ["project-" + (lastNumber + 1), blankProject()]];
}

function apply(target, { path, value, move, projectMove, ganttMove }) {
  if (ganttMove) {
    moveGanttTask(target, ganttMove);
    return;
  }
  if (projectMove) {
    const { id, anchor, after } = projectMove;
    const ids = orderedProjectIds(target);
    if (!ids.includes(id) || !ids.includes(anchor) || id === anchor) return;
    ids.splice(ids.indexOf(id), 1);
    ids.splice(ids.indexOf(anchor) + Number(after), 0, id);
    target.projectOrder = ids;
    return;
  }
  if (move) {
    moveTask(target, move);
    return;
  }
  if (path.at(-3) === "urls" && (path.length === 5 || path.length === 7)) {
    const urls = path.slice(0, -2).reduce((node, key) => node?.[key], target);
    const id = path.at(-2);
    if (typeof urls?.[id] === "string") urls[id] = { address: urls[id], name: "" };
  }
  const [root, projectId, field] = path;
  if (root === "projects" && target.deletedProjects?.includes(projectId)) return;
  if (root === "projects" && path.length === 2 && value === null) {
    delete target.projects[projectId];
    target.deletedProjects = [...(target.deletedProjects || []), projectId];
    if (target.projectOrder) target.projectOrder = target.projectOrder.filter((id) => id !== projectId);
    return;
  }
  const startsProject = field === "title" || field === "description" || field === "archived" ||
    (path.length === 4 && ["tasks", "notes", "urls"].includes(field));
  if (root === "projects" && startsProject && value !== null && /^project-\d+$/.test(projectId) &&
    !Object.hasOwn(target.projects, projectId)) {
    target.projects[projectId] = blankProject();
  }
  const project = root === "projects" && target.projects[projectId];
  if (project && value !== null && (field === "notes" || field === "urls")) project[field] ||= {};
  const parent = path.slice(0, -1).reduce((node, key) => node?.[key], target);
  if (!parent) return;
  const key = path.at(-1);
  if (value === null) delete parent[key];
  else {
    const next = structuredClone(value);
    if (path.at(-2) === "notes" && typeof next === "object" && Object.hasOwn(next, "html") &&
      Number.isFinite(Date.parse(parent[key]?.timestamp))) {
      next.timestamp = parent[key].timestamp;
    }
    parent[key] = next;
  }
}

function persist() {
  localStorage.setItem(cacheKey, JSON.stringify({ workspace, pending }));
}

function edit(path, value) {
  saveOperation({ path, value });
}

function saveOperation(...operations) {
  for (const operation of operations) apply(workspace, operation);
  pending.push(...operations);
  persist();
  showSyncControls();
  queueSync();
}

function node(tag, properties = {}, ...children) {
  const element = Object.assign(document.createElement(tag), properties);
  element.append(...children);
  return element;
}

function label(element, text) {
  element.setAttribute("aria-label", text);
  return element;
}

function button(text, onclick, className = "secondary") {
  return node("button", { type: "button", textContent: text, onclick, className });
}

function editor(tag, value, path, options = {}) {
  return node(tag, {
    value,
    oninput(event) { edit(path, event.currentTarget.value); },
    ...options
  });
}

function today() {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())).toISOString().slice(0, 10);
}

function daysLeft(date) {
  return date ? (Date.parse(date) - Date.parse(today())) / 86400000 : null;
}

function taskDaysLeft(task) {
  return task.complete ? task.completedDays ?? null : daysLeft(task.due);
}

function compareDueDates(a, b) {
  return (a.due ? Date.parse(a.due) : Infinity) - (b.due ? Date.parse(b.due) : Infinity) || 0;
}

function orderedTasks(project) {
  const positions = new Map((project.order || []).map((id, index) => [id, index]));
  return Object.entries(project.tasks).sort(([idA, a], [idB, b]) =>
    compareDueDates(a, b) ||
    (positions.get(idA) ?? Infinity) - (positions.get(idB) ?? Infinity) || 0
  );
}

function canDrop(task, destination, taskId, anchor) {
  return task && destination && taskId !== anchor && (!anchor || task.due === destination.tasks[anchor]?.due);
}

function moveTask(target, { from, taskId, to, anchor, after }) {
  const source = target.projects[from];
  const destination = target.projects[to] || projectEntries(target).find(([id]) => id === to)?.[1];
  const task = source?.tasks[taskId];
  if (!canDrop(task, destination, taskId, anchor)) return;
  const order = orderedTasks(destination).map(([id]) => id).filter((id) => id !== taskId);
  const index = order.indexOf(anchor);
  order.splice(index < 0 ? order.length : index + Number(after), 0, taskId);
  if (source !== destination) {
    target.projects[to] = destination;
    destination.tasks[taskId] = task;
    delete source.tasks[taskId];
    if (source.order) source.order = source.order.filter((id) => id !== taskId);
  }
  destination.order = order;
}

function ganttTasks(target, projects, all) {
  const tasks = projects.flatMap(([id, project]) => orderedTasks(project).map(([taskId, task]) => ({
    id, taskId, task, key: id + "/" + taskId, projectName: project.title || "Untitled project", dueDay: Date.parse(task.due)
  }))).sort((a, b) => compareDueDates(a.task, b.task));
  if (!all || !target.ganttOrder) return tasks;
  const days = new Map();
  for (const row of tasks) {
    if (!days.has(row.task.due)) days.set(row.task.due, []);
    days.get(row.task.due).push(row);
  }
  return Array.from(days).flatMap(([due, rows]) => {
    const order = target.ganttOrder[due];
    if (!order) return rows;
    const positions = new Map(order.map((key, index) => [key, index]));
    const byProject = new Map();
    for (const row of rows) {
      if (!byProject.has(row.id)) byProject.set(row.id, []);
      byProject.get(row.id).push(row);
    }
    // The combined chart remembers project interleaving. Each project's own task order still applies.
    return rows.sort((a, b) => (positions.get(a.key) ?? Infinity) - (positions.get(b.key) ?? Infinity) || 0)
      .map((row) => byProject.get(row.id).shift());
  });
}

function moveGanttTask(target, { from, taskId, to, anchor, after }) {
  const due = target.projects[from]?.tasks[taskId]?.due;
  if (!due || due !== target.projects[to]?.tasks[anchor]?.due || (from === to && taskId === anchor)) return;
  const sameDay = ganttTasks(target, projectEntries(target), true).filter((row) => row.task.due === due);
  const index = sameDay.findIndex((row) => row.id === from && row.taskId === taskId);
  if (index < 0) return;
  const [moved] = sameDay.splice(index, 1);
  const anchorIndex = sameDay.findIndex((row) => row.id === to && row.taskId === anchor);
  if (anchorIndex < 0) return;
  sameDay.splice(anchorIndex + Number(after), 0, moved);
  (target.ganttOrder ||= {})[due] = sameDay.map((row) => row.key);
  const projectRows = sameDay.filter((row) => row.id === from);
  const projectIndex = projectRows.indexOf(moved);
  const next = projectRows[projectIndex + 1];
  const neighbor = next || projectRows[projectIndex - 1];
  if (neighbor) moveTask(target, { from, taskId, to: from, anchor: neighbor.taskId, after: !next });
}

function enableTouchDrag(surface, { canStart = () => true, arm, move, finish }) {
  let touch;
  function clear() {
    clearTimeout(touch?.timer);
    touch = undefined;
  }
  surface.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 1 || !canStart(event.target)) return;
    const { clientX: x, clientY: y, identifier } = event.touches[0];
    clear();
    touch = { x, y, identifier, armed: false };
    touch.timer = setTimeout(() => {
      touch.armed = true;
      arm(touch);
    }, 325);
  }, { passive: true });
  surface.addEventListener("touchmove", (event) => {
    if (!touch) return;
    const point = Array.from(event.touches).find(({ identifier }) => identifier === touch.identifier);
    if (!point) return;
    const dx = point.clientX - touch.x;
    const dy = point.clientY - touch.y;
    if (!touch.armed) {
      if (Math.hypot(dx, dy) > 10) clear();
      return;
    }
    if (event.cancelable) event.preventDefault();
    move(point, dx, dy);
  }, { passive: false });
  surface.addEventListener("touchend", (event) => {
    if (!touch || !Array.from(event.changedTouches).some(({ identifier }) => identifier === touch.identifier)) return;
    const armed = touch.armed;
    clear();
    if (!armed) return;
    if (event.cancelable) event.preventDefault();
    finish(true);
  }, { passive: false });
  surface.addEventListener("touchcancel", () => {
    const armed = touch?.armed;
    clear();
    if (armed) finish(false);
  });
  surface.addEventListener("contextmenu", (event) => {
    if (touchLayout.matches && canStart(event.target)) event.preventDefault();
  });
}

function taskDropPosition(source, row, projectId, anchor, clientY) {
  const task = workspace.projects[source.from]?.tasks[source.taskId];
  const destination = workspace.projects[projectId] || (!anchor && blankProject());
  if (!canDrop(task, destination, source.taskId, anchor)) return null;
  const bounds = row.getBoundingClientRect();
  return anchor && clientY >= bounds.top + bounds.height / 2 ? "after" : "before";
}

function enableDrop(row, projectId, anchor) {
  row.dataset.dropProject = projectId;
  if (anchor) row.dataset.dropTask = anchor;
  row.ondragover = (event) => {
    if (!draggedTask) return;
    const position = taskDropPosition(draggedTask, row, projectId, anchor, event.clientY);
    if (!position) {
      delete row.dataset.drop;
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    row.dataset.drop = position;
  };
  row.ondragleave = (event) => {
    if (!row.contains(event.relatedTarget)) delete row.dataset.drop;
  };
  row.ondrop = (event) => {
    const position = row.dataset.drop;
    delete row.dataset.drop;
    if (!draggedTask || !position) return;
    event.preventDefault();
    saveOperation({ move: { ...draggedTask, to: projectId, anchor, after: position === "after" } });
    draggedTask = undefined;
    render();
  };
}

function enableTaskTouch(link, sourceRow, source) {
  let target;
  enableTouchDrag(link, {
    arm: () => { sourceRow.dataset.taskDragging = ""; },
    move(point) {
      if (target) delete target.row.dataset.drop;
      target = undefined;
      const row = document.elementFromPoint(point.clientX, point.clientY)?.closest("tr[data-drop-project]");
      if (!row) return;
      const { dropProject: to, dropTask: anchor } = row.dataset;
      const position = taskDropPosition(source, row, to, anchor, point.clientY);
      if (!position) return;
      row.dataset.drop = position;
      target = { row, to, anchor, after: position === "after" };
    },
    finish(drop) {
      delete sourceRow.dataset.taskDragging;
      if (target) {
        delete target.row.dataset.drop;
        if (drop) {
          const { to, anchor, after } = target;
          saveOperation({ move: { ...source, to, anchor, after } });
        }
        target = undefined;
        if (drop) render();
      }
      if (needsRender) render();
    }
  });
}

function calendarInput(value, caption, onChange, onKeydown, onInput) {
  return label(node("input", {
    type: "date",
    value,
    onkeydown: onKeydown || null,
    oninput: onInput || null,
    onchange(event) {
      onInput?.();
      onChange(event.currentTarget.value);
    },
    onclick(event) {
      const date = event.currentTarget;
      if (!date.showPicker) return;
      try {
        date.showPicker();
        event.preventDefault();
      } catch { /* Leave the browser's native click behavior available. */ }
    }
  }), caption);
}

function dateCell(value, caption, onChange, onKeydown) {
  const display = node("span");
  const updateDisplay = () => {
    display.textContent = date.value
      ? new Date(date.value + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })
      : "Set date";
  };
  const date = calendarInput(value, caption, onChange, onKeydown, updateDisplay);
  updateDisplay();
  const cell = node("td", {}, node("div", { className: "date" }, display, date));
  cell.onclick = (event) => { if (event.target !== date) date.click(); };
  return cell;
}

const projectDoubleClickDelay = 400;

function projectTitle(id, name, onNamed, prefix) {
  const href = "#" + prefix + "project/" + id;
  const caption = name || (prefix ? "Untitled project" : "Project name");
  const className = name ? "project-title" : "project-title untitled";
  const title = touchLayout.matches ? button(caption, null, className)
    : node("a", { className, href, draggable: false }, caption);
  Object.assign(title, {
    draggable: false,
    title: name || "Name this project"
  });
  let clickTimer;
  function activate() {
    if (!title.isConnected) return;
    if (name || prefix) {
      location.hash = href;
    } else {
      const input = label(node("input", {
        className: "project-title inline-project-title",
        placeholder: "Project name", maxLength: 100, enterKeyHint: "done", autocomplete: "off"
      }), "Project name");
      let finished = false;
      function finish(save, focusTitle) {
        if (finished || !input.isConnected) return;
        finished = true;
        const newName = save ? input.value.trim() : "";
        if (newName) edit(["projects", id, "title"], newName);
        const nextTitle = newName ? projectTitle(id, newName, onNamed, prefix) : title;
        input.replaceWith(nextTitle);
        if (newName) onNamed(newName);
        if (focusTitle) nextTitle.focus();
      }
      input.onkeydown = (keyEvent) => {
        if (keyEvent.isComposing || !["Enter", "Escape"].includes(keyEvent.key)) return;
        keyEvent.preventDefault();
        finish(keyEvent.key === "Enter", true);
      };
      input.onblur = () => finish(true, false);
      title.replaceWith(input);
      input.focus();
    }
  }
  title.onclick = (event) => {
    if ((name || prefix) && title.tagName === "A" && (event.ctrlKey || event.metaKey || event.shiftKey)) return;
    event.preventDefault();
    clearTimeout(clickTimer);
    if (event.detail === 0) activate();
    else if (event.detail === 1) clickTimer = setTimeout(activate, projectDoubleClickDelay);
  };
  return title;
}

function projectCard(id, project, onNamed, prefix) {
  const path = ["projects", id];
  const tasks = orderedTasks(project);
  const title = projectTitle(id, project.title, onNamed, prefix);
  const heading = node("div", { className: "project-head" },
    button("Gantt", () => { location.hash = prefix + "gantt/project/" + id; }, "gantt-button"),
    node("h2", {}, title),
    button("Gantt All", () => { location.hash = prefix + "gantt/all/" + id; }, "gantt-button"));
  const toggleArchive = () => { location.hash = prefix ? "" : "archive"; };
  const archiveGesture = (target) => !target.closest(".gantt-button, input");
  heading.ondblclick = (event) => {
    if (archiveGesture(event.target)) {
      event.preventDefault();
      toggleArchive();
    }
  };
  let lastTap = -Infinity;
  heading.onclick = (event) => {
    if (!touchLayout.matches || event.detail !== 1 || !archiveGesture(event.target)) return;
    const now = performance.now();
    if (now - lastTap < projectDoubleClickDelay) toggleArchive();
    lastTap = now;
  };
  const sort = button("Days Left", () => { edit([...path, "order"], null); render(); }, "sort-days");
  sort.title = "Reset same-day order";
  const daysHeader = node("th", { scope: "col" }, sort);
  daysHeader.setAttribute("aria-sort", "ascending");
  const table = node("table", {}, node("thead", {},
    node("tr", {}, label(node("th", { scope: "col" }), "Complete"),
      node("th", { scope: "col" }, "Task"), node("th", { scope: "col" }, "Due Date"), daysHeader)
  ));
  const body = node("tbody");
  for (const [taskId, task] of tasks) {
    const taskPath = [...path, "tasks", taskId];
    const days = taskDaysLeft(task);
    const complete = label(node("input", {
      type: "checkbox", checked: task.complete,
      onchange(event) {
        const checked = event.currentTarget.checked;
        saveOperation(
          { path: [...taskPath, "complete"], value: checked },
          { path: [...taskPath, "completedDays"], value: checked ? daysLeft(task.due) : null }
        );
        render();
      }
    }), "Complete " + task.name);
    const href = "#" + prefix + "task/" + id + "/" + taskId;
    const link = touchLayout.matches ? button(task.name, () => { location.hash = href; }, "task-link")
      : node("a", { href, className: "task-link", draggable: false }, task.name);
    const row = node("tr", {
      className: task.complete ? "done" : days < 0 ? "overdue" : "",
      draggable: !prefix && !touchLayout.matches,
      ondragstart(event) {
        draggedTask = { from: id, taskId };
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", task.name);
      },
      ondragend() {
        draggedTask = undefined;
        $("view").querySelectorAll("tr[data-drop]").forEach((row) => delete row.dataset.drop);
      }
    },
      node("td", {}, complete), node("td", {}, link), dateCell(task.due, "Due date for " + task.name, (due) => {
        edit([...taskPath, "due"], due);
        render();
      }),
      node("td", {}, days === null ? "—" : String(days))
    );
    if (!prefix) {
      enableDrop(row, id, taskId);
      if (touchLayout.matches) enableTaskTouch(link, row, { from: id, taskId });
    }
    body.append(row);
  }
  table.append(body);
  const card = node("section", { className: "project" }, heading, table);
  if (prefix) return card;
  const draft = taskDrafts.get(id) || { name: "", due: "" };
  taskDrafts.set(id, draft);
  function addTask(event) {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    const taskName = name.value.trim();
    if (!taskName) return;
    edit([...path, "tasks", crypto.randomUUID()], {
      name: taskName, due: draftDate.querySelector("input").value || today(),
      complete: false, description: "", notes: {}, urls: {}
    });
    taskDrafts.delete(id);
    render();
    $(name.id).focus();
  }
  const name = label(node("input", {
    id: "new-task-" + id,
    className: "new-task",
    placeholder: "New task",
    enterKeyHint: "enter",
    maxLength: 180,
    value: draft.name,
    oninput() { draft.name = name.value; },
    onkeydown: addTask
  }), "New task");
  const draftDate = dateCell(draft.due, "Due date for new task", (due) => { draft.due = due; }, addTask);
  const newRow = node("tr", { className: "new-task-row" },
    node("td"), node("td", {}, name), draftDate, node("td"));
  enableDrop(newRow, id);
  body.append(newRow);
  return card;
}

function httpUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch { return ""; }
}

const noteTags = new Set(["B", "STRONG", "I", "EM", "U", "BR", "DIV", "P", "UL", "OL", "LI"]);
const noteDateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, weekday: "short"
});

function showNoteTimestamp(time, timestamp) {
  if (!timestamp) return;
  const date = new Date(timestamp);
  const parts = Object.fromEntries(noteDateFormat.formatToParts(date).map(({ type, value }) => [type, value]));
  const { month, day, year, hour, minute, dayPeriod, weekday } = parts;
  time.dateTime = timestamp;
  time.textContent = month + " " + day + " " + year + "  " + hour + ":" + minute + " " + dayPeriod.toLowerCase() + " " + weekday;
  time.hidden = false;
}

function cleanNote(markup) {
  const template = node("template", { innerHTML: markup });
  const output = node("div");
  function copy(source, target) {
    for (const child of source.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        target.append(child.textContent);
      } else if (noteTags.has(child.nodeName)) {
        const allowed = node(child.nodeName.toLowerCase());
        copy(child, allowed);
        target.append(allowed);
      } else if (child.nodeName === "SPAN") {
        copy(child, target);
      }
    }
  }
  copy(template.content, output);
  return output.innerHTML;
}

function noteField(id, value, path, caption) {
  const body = label(node("div", {
    id, className: "note-body", contentEditable: "true", role: "textbox", spellcheck: true
  }), caption);
  body.setAttribute("aria-multiline", "true");
  if (typeof value === "string") body.textContent = value;
  else body.innerHTML = cleanNote(value.html);
  const time = node("time", { className: "note-timestamp", hidden: true });
  let timestamp = Number.isFinite(Date.parse(value?.timestamp)) ? value.timestamp : null;
  showNoteTimestamp(time, timestamp);
  let savedHtml = body.innerHTML;
  let selectionRange;
  const save = () => {
    const html = cleanNote(body.innerHTML);
    if (html === savedHtml) return;
    savedHtml = html;
    if (!timestamp) {
      timestamp = new Date().toISOString();
      showNoteTimestamp(time, timestamp);
    }
    edit(path, { html, timestamp });
  };
  body.oninput = save;
  body.onblur = () => {
    const selection = window.getSelection();
    if (selection.rangeCount && body.contains(selection.anchorNode) && body.contains(selection.focusNode)) {
      selectionRange = selection.getRangeAt(0).cloneRange();
    }
  };
  body.onpaste = (event) => {
    event.preventDefault();
    document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
    save();
  };
  body.ondrop = (event) => event.preventDefault();
  const tools = [
    ["B", "Bold", "bold"], ["I", "Italic", "italic"], ["U", "Underline", "underline"],
    ["• List", "Bulleted list", "insertUnorderedList"], ["1. List", "Numbered list", "insertOrderedList"]
  ].map(([text, name, command]) => {
    const tool = label(button(text, () => {
      const selection = window.getSelection();
      if (!body.contains(selection.anchorNode)) {
        body.focus();
        if (selectionRange) {
          selection.removeAllRanges();
          selection.addRange(selectionRange);
        }
      }
      document.execCommand(command);
      save();
    }, "note-tool"), name);
    tool.title = name;
    tool.onmousedown = (event) => event.preventDefault();
    return tool;
  });
  return {
    body,
    panel: node("div", { className: "note-panel" }, time,
      label(node("div", { className: "note-tools", role: "group" }, ...tools), caption + " formatting"), body)
  };
}

function entries(item, path, field, singular, title, project) {
  const isUrl = field === "urls";
  const add = button("Add " + singular, () => {
    const id = crypto.randomUUID();
    edit([...path, field, id], isUrl ? { address: "", name: "" } : { html: "", timestamp: new Date().toISOString() });
    render();
    if (isUrl) document.getElementById("edit-url-" + id)?.click();
    else document.getElementById(id)?.focus();
  });
  const section = node("section");
  if (!project) section.append(node("div", { className: "section-heading" }, node("h3", {}, title), add));
  Object.entries(item[field] || {}).forEach(([id, value], index) => {
    const entryPath = [...path, field, id];
    const url = isUrl && (typeof value === "string" ? { address: value, name: "" } : value);
    const note = !isUrl && noteField(id, value, entryPath, "Note " + (index + 1));
    const control = isUrl ? editor("input", url.address, [...entryPath, "address"], {
      id, type: "url", placeholder: "https://example.com"
    }) : note.body;
    const friendlyName = isUrl && editor("input", url.name, [...entryPath, "name"]);
    const remove = button("Remove", () => {
      const empty = isUrl ? !control.value && !friendlyName.value : !control.textContent.trim();
      if (empty || confirm("Remove this " + singular + "?")) {
        edit(entryPath, null);
        render();
      }
    });
    label(remove, "Remove " + singular + " " + (index + 1));
    const fields = node("div", { className: "entry-fields" },
      isUrl ? node("label", {}, "URL " + (index + 1), control) : note.panel);
    if (!isUrl) {
      section.append(node("div", { className: "entry" }, fields, remove));
      return;
    }

    fields.prepend(node("label", {}, "Friendly name", friendlyName));
    fields.hidden = true;
    const link = node("a", { target: "_blank", rel: "noopener noreferrer" });
    const updateLink = () => {
      const href = httpUrl(control.value);
      link.textContent = friendlyName.value.trim() || control.value.trim() || "Untitled URL";
      if (href) link.href = href;
      else link.removeAttribute("href");
    };
    const editButton = button("Edit", () => {
      fields.hidden = !fields.hidden;
      link.hidden = !fields.hidden;
      editButton.textContent = fields.hidden ? "Edit" : "Done";
      updateLink();
      if (fields.hidden) editButton.focus();
      else friendlyName.focus();
    });
    editButton.id = "edit-url-" + id;
    fields.onkeydown = (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      editButton.click();
    };
    updateLink();
    const actions = node("div", { className: "entry-actions" }, editButton, remove);
    section.append(node("div", { className: "entry" }, node("div", {}, link, fields), actions));
  });
  return { section, add };
}

function detail(item, path, prefix) {
  const project = path.length === 2;
  const field = project ? "title" : "name";
  const namePath = [...path, field];
  const caption = project ? "Project name" : "Task name";
  const name = label(editor("input", item[field], namePath, {
    className: "detail-title", placeholder: caption, maxLength: project ? 100 : 180,
    ...(!project && { oninput: null }),
    onchange(event) {
      const input = event.currentTarget;
      const trimmed = input.value.trim() || (project ? "" : item.name);
      if (!project || trimmed !== input.value) edit(namePath, trimmed);
      input.value = trimmed;
    }
  }), caption);
  const archive = node("input", {
    type: "checkbox", checked: Boolean(item.archived),
    onchange(event) { edit([...path, "archived"], event.currentTarget.checked); }
  });
  const description = editor("textarea", item.description || "", [...path, "description"], { rows: project ? 2 : 5 });
  const notes = entries(item, path, "notes", "note", "Notes", project);
  const urls = entries(item, path, "urls", "URL", "URLs", project);
  const heading = node("h2", {}, name);
  const header = project ? node("div", { className: "project-detail-header" },
    heading, node("div", { className: "project-detail-add" }, notes.add, urls.add)) : heading;
  const page = node("article", { className: project ? "detail" : "detail task-detail" },
    node("a", { href: "#" + prefix }, prefix ? "← Archived" : "← Projects"),
    header,
    node("label", { className: "archive-control" }, archive, "Archive"),
    node("label", {}, "Description", description),
    notes.section,
    urls.section
  );
  if (!project || Object.hasOwn(workspace.projects, path[1])) {
    const deleteButton = button(project ? "Delete project" : "Delete task", () => {
      const question = project ? "Delete this project and all its tasks, notes, and URLs?" : "Delete this task?";
      if (confirm(question)) { edit(path, null); location.hash = prefix; }
    }, "secondary danger");
    (project ? header : page).append(deleteButton);
  }
  return page;
}

function enableGanttDrag(track, bar, { axis, task, changeDue, projectId, countdown }) {
  const originalOffset = bar.style.getPropertyValue("--task-offset");
  let press;
  let drag;
  let ignoreClickUntil = 0;

  function begin(x, y) {
    drag = { x, y, scroller: track.closest(".gantt-scroll") };
    track.dataset.ganttDragging = "";
  }

  function preview(x) {
    const visible = drag.scroller.getBoundingClientRect();
    const frozenWidth = track.previousElementSibling.getBoundingClientRect().width;
    const position = Math.min(visible.right - 1, Math.max(visible.left + frozenWidth, x));
    const index = Math.max(0, Math.min(axis.days - 1, axis.indexAt(track, position)));
    drag.date = axis.dateAt(index);
    bar.style.setProperty("--task-offset", axis.offsetAt(index));
    countdown.show(projectId, drag.date, x, drag.y);
  }

  function edgeScroll() {
    if (!drag || !track.isConnected) {
      finish(false);
      return;
    }
    const { left, right } = drag.scroller.getBoundingClientRect();
    const labelWidth = track.previousElementSibling.getBoundingClientRect().width;
    const direction = drag.x >= right - 22 ? 1 : drag.x <= left + labelWidth + 22 ? -1 : 0;
    if (direction && axis.scroll(drag.scroller, direction * 8)) preview(drag.x);
    drag.frame = requestAnimationFrame(edgeScroll);
  }

  function move(x, y) {
    drag.x = x;
    drag.y = y;
    preview(x);
    if (!drag.frame) drag.frame = requestAnimationFrame(edgeScroll);
  }

  function finish(drop) {
    if (!drag) return;
    const { date, frame } = drag;
    drag = undefined;
    cancelAnimationFrame(frame);
    delete track.dataset.ganttDragging;
    countdown.hide();
    ignoreClickUntil = performance.now() + 350;
    const due = drop && date !== undefined ? new Date(date).toISOString().slice(0, 10) : task.due;
    if (due !== task.due) {
      setTimeout(() => changeDue(due), 0);
    } else {
      bar.style.setProperty("--task-offset", originalOffset);
      if (needsRender) render();
    }
  }

  track.addEventListener("click", (event) => {
    if (performance.now() >= ignoreClickUntil) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  bar.onpointerdown = (event) => {
    if (event.button !== 0 || event.pointerType === "touch") return;
    press = { x: event.clientX, id: event.pointerId };
    bar.setPointerCapture(event.pointerId);
  };
  bar.onpointermove = (event) => {
    if (press?.id !== event.pointerId) return;
    if (!drag && Math.abs(event.clientX - press.x) < 5) return;
    if (!drag) begin(press.x, event.clientY);
    move(event.clientX, event.clientY);
  };
  bar.onpointerup = (event) => {
    if (press?.id !== event.pointerId) return;
    press = undefined;
    finish(true);
  };
  bar.onlostpointercapture = (event) => {
    if (press?.id !== event.pointerId) return;
    press = undefined;
    finish(false);
  };
  if (touchLayout.matches) {
    enableTouchDrag(bar, {
      arm: ({ x, y }) => begin(x, y),
      move: ({ clientX, clientY }) => move(clientX, clientY),
      finish
    });
  }
}

function ganttDaysThatFit(taskWidth) {
  const layout = getComputedStyle(document.documentElement);
  const dayWidth = parseFloat(layout.getPropertyValue("--gantt-day-width"));
  const padding = parseFloat(layout.getPropertyValue("--gantt-side-padding"));
  const available = document.documentElement.clientWidth - 2 * padding - taskWidth - 2;
  return Math.max(7, Math.floor(available / dayWidth));
}

function ganttTaskWidth(timeline) {
  let widest = 64;
  for (const cell of timeline.querySelectorAll(".gantt-task")) {
    const style = getComputedStyle(cell);
    const [name, ...counts] = cell.children;
    const countWidth = counts.reduce((width, count) => width + count.getBoundingClientRect().width, 0);
    const inset = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) +
      parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    const total = name.scrollWidth + countWidth + inset + counts.length * parseFloat(style.columnGap);
    widest = Math.max(widest, Math.ceil(total) + 1);
  }
  const layout = getComputedStyle(document.documentElement);
  const dayWidth = parseFloat(layout.getPropertyValue("--gantt-day-width"));
  const padding = parseFloat(layout.getPropertyValue("--gantt-side-padding"));
  const limit = Math.max(64, document.documentElement.clientWidth - 2 * padding - 3 * dayWidth - 2);
  return Math.min(widest, limit);
}

function enableGanttTaskDrag(timeline, rows, { all, axis, countdown }) {
  const dateMarker = node("div", { className: "gantt-drop-column", hidden: true, ariaHidden: "true" });
  timeline.append(dateMarker);
  let source;
  let target;
  let point;
  let scrollFrame;

  function clearTarget() {
    if (target?.row) delete target.row.dataset.ganttDrop;
    if (target?.header) delete target.header.dataset.ganttDateDrop;
    dateMarker.hidden = true;
    target = undefined;
  }

  function mark(element, x, y) {
    clearTarget();
    const track = element?.closest(".gantt-track, .gantt-ticks");
    if (track) {
      const dateIndex = axis.indexAt(track, x);
      const header = axis.headers[dateIndex];
      if (!header) {
        countdown.hide();
        return false;
      }
      header.dataset.ganttDateDrop = "";
      dateMarker.style.setProperty("--drop-column", dateIndex);
      dateMarker.hidden = false;
      target = { date: axis.dateAt(dateIndex), header };
      countdown.show(source.id, target.date, x, y);
      return true;
    }
    countdown.hide();
    const row = element?.closest(".gantt-task")?.closest(".gantt-row");
    const task = rows.get(row);
    if (!source.due || !task || row === source.row || task.due !== source.due) return false;
    const bounds = row.getBoundingClientRect();
    const after = y >= bounds.top + bounds.height / 2;
    row.dataset.ganttDrop = after ? "after" : "before";
    target = { ...task, row, after };
    return true;
  }

  function edgeScroll() {
    if (!timeline.isConnected || !source || !point) {
      finish(false);
      return;
    }
    const scroller = timeline.parentElement;
    const { left, right, top, bottom } = scroller.getBoundingClientRect();
    const axisStart = timeline.querySelector(".gantt-header > :first-child").getBoundingClientRect().right;
    const x = point.x >= right - 22 ? 8 : point.x >= axisStart && point.x <= axisStart + 22 ? -8 : 0;
    const y = point.y >= bottom - 22 ? 6 : point.y <= top + 22 ? -6 : 0;
    const horizontal = x && axis.scroll(scroller, x);
    const { scrollTop } = scroller;
    if (y) scroller.scrollTop += y;
    if (horizontal || scroller.scrollTop !== scrollTop) {
      mark(document.elementFromPoint(point.x, point.y), point.x, point.y);
    }
    scrollFrame = requestAnimationFrame(edgeScroll);
  }

  function hover(element, x, y) {
    point = { x, y };
    if (!scrollFrame) scrollFrame = requestAnimationFrame(edgeScroll);
    return mark(element, x, y);
  }

  function begin(row, task) {
    source = { ...task, row };
    row.dataset.ganttRowDragging = "";
  }

  function finish(drop) {
    if (!source) return;
    let changed = false;
    if (drop && target?.date !== undefined) {
      const task = workspace.projects[source.id]?.tasks[source.taskId];
      const date = new Date(target.date).toISOString().slice(0, 10);
      if (task && task.due !== date) {
        edit(["projects", source.id, "tasks", source.taskId, "due"], date);
        changed = true;
      }
    } else if (drop && target?.row) {
      const move = { from: source.id, taskId: source.taskId, to: target.id, anchor: target.taskId, after: target.after };
      saveOperation(all ? { ganttMove: move } : { move });
      changed = true;
    }
    delete source.row.dataset.ganttRowDragging;
    source = undefined;
    cancelAnimationFrame(scrollFrame);
    scrollFrame = undefined;
    point = undefined;
    clearTarget();
    countdown.hide();
    if (changed || needsRender) render();
  }

  timeline.ondragover = (event) => {
    if (!source || !hover(event.target, event.clientX, event.clientY)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  };
  timeline.ondragleave = (event) => {
    if (timeline.contains(event.relatedTarget)) return;
    const bounds = timeline.parentElement.getBoundingClientRect();
    if (event.clientX >= bounds.left && event.clientX < bounds.right &&
      event.clientY >= bounds.top && event.clientY < bounds.bottom) return;
    clearTarget();
    countdown.hide();
    cancelAnimationFrame(scrollFrame);
    scrollFrame = undefined;
  };
  timeline.ondrop = (event) => {
    if (!source || !mark(event.target, event.clientX, event.clientY)) return;
    event.preventDefault();
    finish(true);
  };
  for (const [row, task] of rows) {
    const name = row.querySelector(".gantt-task");
    name.classList.add("gantt-reorderable");
    name.draggable = !touchLayout.matches;
    name.ondragstart = (event) => {
      begin(row, task);
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", name.textContent);
    };
    name.ondragend = () => finish(false);
    if (touchLayout.matches) {
      enableTouchDrag(name, {
        arm: () => begin(row, task),
        move: ({ clientX, clientY }) => hover(document.elementFromPoint(clientX, clientY), clientX, clientY),
        finish
      });
    }
  }
}

function gantt(projects, all, returnProjectId, prefix) {
  const day = 86400000;
  const tasks = ganttTasks(workspace, projects, all);
  const chart = node("article", { className: "gantt-view" },
    node("a", { href: "#" + prefix + (returnProjectId ? "projects/" + returnProjectId : "") }, prefix ? "← Archived" : "← Projects"),
    node("div", { className: "gantt-heading" },
      node("h2", {}, all ? "Gantt All" : "Gantt · " + (projects[0][1].title || "Untitled project")),
      node("a", { className: "dayflow-button", href: "https://esemmelman.github.io/DayFlow/",
        target: "_blank", rel: "noopener noreferrer" }, "Dayflow")));
  const dated = tasks.filter((row) => Number.isFinite(row.dueDay));
  const latestByProject = new Map();
  for (const { id, dueDay } of dated) {
    latestByProject.set(id, Math.max(latestByProject.get(id) ?? -Infinity, dueDay));
  }
  const first = dated.length ? dated.reduce((min, row) => Math.min(min, row.dueDay), Infinity) - 3 * day : Date.parse(today());
  const last = dated.length ? dated.reduce((max, row) => Math.max(max, row.dueDay), first) + 7 * day : first;
  const preview = node("output", { className: "gantt-drag-days", hidden: true, ariaLabel: "Days until the project's latest due date" });
  chart.append(preview);
  const countdown = {
    show(projectId, date, x, y) {
      const latest = latestByProject.get(projectId);
      if (latest === undefined) {
        preview.hidden = true;
        return;
      }
      const count = String((latest - date) / day);
      if (preview.value !== count) preview.value = count;
      preview.hidden = false;
      preview.style.left = Math.max(4, Math.min(x + 12, document.documentElement.clientWidth - preview.offsetWidth - 4)) + "px";
      preview.style.top = Math.max(4, y - preview.offsetHeight - 8) + "px";
    },
    hide() {
      preview.hidden = true;
    }
  };
  const scheduledDays = (last - first) / day + 1;
  const dateFormat = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", weekday: "short", timeZone: "UTC" });
  const monthFormat = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
  const formattedDate = (date) => {
    const parts = dateFormat.formatToParts(date);
    return ["month", "day", "weekday"].map((type) => parts.find((part) => part.type === type).value).join(" ");
  };
  const ticks = node("div", { className: "gantt-ticks" });
  const timeline = node("div", { className: "gantt-timeline" },
    node("div", { className: "gantt-row gantt-header" }, node("span", {}, "Task"), ticks));
  const axis = {
    first, days: scheduledDays, headers: [],
    dateAt(index) {
      return this.first + index * day;
    },
    offsetAt(index) {
      return (this.dateAt(index) - first) / day;
    },
    indexAt(track, x) {
      const bounds = track.getBoundingClientRect();
      return Math.floor((x - bounds.left) / (bounds.width / this.days));
    },
    scroll(scroller, step) {
      const before = scroller.scrollLeft;
      const atEdge = step < 0 ? before <= 1 : before + scroller.clientWidth >= scroller.scrollWidth - 1;
      if (atEdge) {
        const addedDays = 28;
        const dayWidth = this.headers[0].getBoundingClientRect().width;
        this.days += addedDays;
        if (step < 0) this.first -= addedDays * day;
        drawDates();
        if (step < 0) scroller.scrollLeft = before + addedDays * dayWidth;
      }
      scroller.scrollLeft += step;
      return atEdge || scroller.scrollLeft !== before;
    }
  };
  function drawDates() {
    const cells = document.createDocumentFragment();
    axis.headers = [];
    for (let index = 0; index < axis.days; index++) {
      const date = new Date(axis.dateAt(index));
      const caption = formattedDate(date);
      const weekDay = date.getUTCDay();
      if (!index || date.getUTCDate() === 1) {
        const nextMonth = new Date(date);
        nextMonth.setUTCMonth(date.getUTCMonth() + 1, 1);
        const count = Math.min(axis.days - index, (nextMonth - date) / day);
        const band = node("div", { className: "gantt-month" }, node("span", {}, monthFormat.format(date)));
        band.style.gridColumn = (index + 1) + " / span " + count;
        cells.append(band);
      }
      const header = label(node("div", {
        className: "gantt-date" + (weekDay === 0 || weekDay === 6 ? " weekend" : ""), title: caption, role: "group"
      }, node("span", {}, String(date.getUTCDate())), node("span", {}, "SMTWTFS"[weekDay])), caption);
      header.style.gridColumn = String(index + 1);
      cells.append(header);
      axis.headers.push(header);
    }
    timeline.dataset.ganttFirst = axis.first;
    timeline.style.setProperty("--gantt-days", axis.days);
    timeline.style.setProperty("--gantt-origin-shift", (first - axis.first) / day);
    timeline.style.setProperty("--weekend-phase", (new Date(axis.first).getUTCDay() + 1) % 7);
    ticks.replaceChildren(cells);
  }
  if (!tasks.length) timeline.append(node("p", { className: "gantt-empty" }, "No tasks"));
  const dragRows = new Map();
  for (const { id, taskId, task, projectName, dueDay } of tasks) {
    const cell = node("div", { className: "gantt-track", title: "Change due date for " + task.name });
    const changeDue = (value) => {
      edit(["projects", id, "tasks", taskId, "due"], value);
      render();
    };
    const offset = Number.isFinite(dueDay) ? (dueDay - first) / day : 0;
    if (Number.isFinite(dueDay)) {
      const summary = (task.complete ? "Complete" : "Incomplete") + " · " + formattedDate(dueDay);
      const bar = label(node("span", { className: task.complete ? "gantt-bar done" : "gantt-bar", title: summary, role: "img" }), summary);
      bar.style.setProperty("--task-offset", offset);
      cell.append(bar);
      enableGanttDrag(cell, bar, { axis, task, changeDue, projectId: id, countdown });
    } else {
      cell.append(node("span", { className: "gantt-empty" }, "No dates"));
    }
    const due = calendarInput(task.due || "", "Due date for " + task.name, changeDue);
    const dueCell = node("div", { className: "gantt-due" }, due);
    dueCell.style.setProperty("--due-offset", offset);
    cell.append(dueCell);
    cell.onclick = (event) => {
      if (event.target === due) return;
      const index = axis.indexAt(cell, event.clientX);
      if (index >= 0 && index < axis.days) dueCell.style.setProperty("--due-offset", axis.offsetAt(index));
      due.click();
    };
    const projectText = all ? " (" + projectName + ")" : "";
    const href = "#" + prefix + "task/" + id + "/" + taskId;
    const name = touchLayout.matches ? button(task.name, () => { location.hash = href; }, "gantt-task-edit")
      : node("a", { href, draggable: false }, task.name);
    const taskLabel = node("div", { className: "gantt-task" },
      node("span", { className: "gantt-task-name", title: task.name + projectText }, name, projectText),
      node("span", { className: "gantt-days-left" }, " " + (taskDaysLeft(task) ?? "—")));
    if (Number.isFinite(dueDay)) {
      const gap = (latestByProject.get(id) - dueDay) / day;
      taskLabel.append(label(node("span", {
        className: "gantt-project-gap", role: "img",
        title: "Days from this task's due date to the project's latest due date"
      }, String(gap)), "Project due-date gap: " + gap + " days"));
    }
    const row = node("div", { className: "gantt-row" }, taskLabel, cell);
    timeline.append(row);
    dragRows.set(row, { id, taskId, due: task.due });
  }
  if (!prefix) enableGanttTaskDrag(timeline, dragRows, { all, axis, countdown });
  chart.append(label(node("div", { className: "gantt-scroll", tabIndex: 0, role: "region" }, timeline), "Gantt timeline"));
  return {
    chart,
    fit() {
      ganttViewportWidth = document.documentElement.clientWidth;
      const width = ganttTaskWidth(timeline);
      timeline.style.setProperty("--gantt-task-width", width + "px");
      axis.days = Math.max(ganttDaysThatFit(width), scheduledDays);
      drawDates();
    }
  };
}

function projectBoard(projects, prefix) {
  const archiveHeader = prefix ? node("div", { className: "archive-header" },
    node("a", { href: "#" }, "← Projects"), node("h2", {}, "Archived")) : null;
  if (!projects.length) {
    return node("div", { className: "project-board" }, archiveHeader, node("p", {}, "No archived projects or tasks."));
  }
  const strip = label(node("div", { className: "projects", tabIndex: 0, role: "region" }), "Projects");
  const nav = label(node("nav", { className: "project-pages" }), "Choose project");
  const cards = new Map();
  let activeIds = projects.filter(([, project]) => !isBlankProject(project)).map(([id]) => id);
  let sourceId;
  let dropCard;
  let dragPoint;
  let scrollFrame;

  function markProjectDrop(element) {
    if (dropCard) delete dropCard.dataset.projectDrop;
    const card = element?.closest("[data-project-reorderable]");
    const id = card?.dataset.projectId;
    dropCard = id && id !== sourceId ? card : undefined;
    if (dropCard) dropCard.dataset.projectDrop = activeIds.indexOf(sourceId) < activeIds.indexOf(id) ? "after" : "before";
    return dropCard;
  }

  function scrollProjectEdge() {
    scrollFrame = undefined;
    if (!strip.isConnected || !sourceId || !dragPoint || dragPoint.x < strip.getBoundingClientRect().right - 28) return;
    const previous = strip.scrollLeft;
    strip.scrollLeft += 8;
    if (strip.scrollLeft === previous) return;
    markProjectDrop(document.elementFromPoint(dragPoint.x, dragPoint.y));
    scrollFrame = requestAnimationFrame(scrollProjectEdge);
  }

  function clearProjectHover() {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = dragPoint = undefined;
    markProjectDrop(null);
  }

  function finishProjectDrag() {
    delete cards.get(sourceId).dataset.projectDragging;
    delete strip.dataset.projectDragActive;
    sourceId = undefined;
    clearProjectHover();
  }

  strip.ondragover = (event) => {
    if (!sourceId) return;
    dragPoint = { x: event.clientX, y: event.clientY };
    if (scrollFrame === undefined) scrollFrame = requestAnimationFrame(scrollProjectEdge);
    if (!markProjectDrop(event.target)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  };
  strip.ondragleave = (event) => {
    if (!sourceId || strip.contains(event.relatedTarget)) return;
    const { left, right, top, bottom } = strip.getBoundingClientRect();
    if (event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom) return;
    clearProjectHover();
  };
  strip.ondrop = (event) => {
    if (!sourceId) return;
    const anchor = markProjectDrop(event.target)?.dataset.projectId;
    if (!anchor) return;
    event.preventDefault();
    const id = sourceId;
    finishProjectDrag();
    placeProject(id, anchor);
  };

  function placeProject(id, anchor) {
    if (!anchor || id === anchor) return;
    const after = activeIds.indexOf(id) < activeIds.indexOf(anchor);
    saveOperation({ projectMove: { id, anchor, after } });
    render();
  }

  function enableProjectDrag(card, id) {
    card.dataset.projectReorderable = "";
    card.draggable = !touchLayout.matches;
    card.ondragstart = (event) => {
      if (event.target !== card) return;
      sourceId = id;
      strip.dataset.projectDragActive = "";
      card.dataset.projectDragging = "";
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", card.querySelector(".project-title").textContent);
    };
    card.ondragend = (event) => {
      if (event.target !== card || sourceId !== id) return;
      finishProjectDrag();
      if (needsRender) render();
    };
    const heading = card.querySelector(".project-head");
    const title = heading.querySelector(".project-title");
    title.setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight");
    const neighbor = (direction) => activeIds[activeIds.indexOf(id) + direction];
    heading.onkeydown = (event) => {
      if (!event.target.matches("a.project-title, button.project-title") ||
        !event.altKey || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      placeProject(id, neighbor(event.key === "ArrowLeft" ? -1 : 1));
    };

    if (touchLayout.matches) {
      let direction;
      enableTouchDrag(heading, {
        canStart: (target) => !target.closest(".gantt-button, input"),
        arm: () => { card.dataset.projectDragging = ""; },
        move(_point, dx, dy) {
          direction = Math.abs(dx) >= 35 && Math.abs(dx) > Math.abs(dy) ? Math.sign(dx) : undefined;
        },
        finish(drop) {
          delete card.dataset.projectDragging;
          if (drop && direction) placeProject(id, neighbor(direction));
          direction = undefined;
          if (needsRender) render();
        }
      });
    }
  }

  function appendProject([id, project], index) {
    const card = projectCard(id, project, (name) => {
      label(control, name);
      const entries = projectEntries(workspace);
      activeIds = entries.filter(([, item]) => !isBlankProject(item)).map(([key]) => key);
      entries.forEach((entry, position) => {
        if (!cards.has(entry[0])) appendProject(entry, position);
      });
      if (activeIds.length > 1) {
        for (const key of activeIds) {
          const activeCard = cards.get(key);
          if (!activeCard.hasAttribute("data-project-reorderable")) enableProjectDrag(activeCard, key);
        }
        card.querySelector(".project-title").setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight");
      }
      updatePage();
    }, prefix);
    const control = label(button("", () => {
      strip.scrollLeft = card.offsetLeft - strip.firstElementChild.offsetLeft;
    }, "project-page"), project.title || "Project " + (index + 1));
    cards.set(id, card);
    card.dataset.projectId = id;
    if (!prefix && activeIds.includes(id) && activeIds.length > 1) enableProjectDrag(card, id);
    strip.append(card);
    nav.append(control);
  }
  projects.forEach(appendProject);
  const updatePage = () => {
    const selected = Math.round(strip.scrollLeft / (strip.clientWidth + 9));
    Array.from(nav.children).forEach((control, index) => control.setAttribute("aria-current", String(selected === index)));
  };
  strip.addEventListener("scroll", updatePage, { passive: true });
  nav.firstElementChild.setAttribute("aria-current", "true");
  const board = node("div", { className: "project-board" }, strip, nav);
  if (archiveHeader) board.prepend(archiveHeader);
  return board;
}

function projectStartOffset(strip, id) {
  const card = Array.from(strip?.children || []).find((element) => element.dataset.projectId === id);
  return card ? card.offsetLeft - strip.firstElementChild.offsetLeft : null;
}

function render() {
  needsRender = false;
  const previous = $("view").querySelector(".projects");
  if (previous) projectScroll = previous.scrollLeft;
  const previousGantt = $("view").querySelector(".gantt-scroll");
  const ganttTop = previousGantt?.scrollTop || 0;
  const dayWidth = previousGantt?.querySelector(".gantt-date").getBoundingClientRect().width;
  const visibleDay = dayWidth
    ? Number(previousGantt.firstElementChild.dataset.ganttFirst) + previousGantt.scrollLeft / dayWidth * 86400000
    : null;
  const parts = location.hash.slice(1).split("/");
  const archive = parts[0] === "archive";
  const prefix = archive ? "archive/" : "";
  const [route, projectId, taskId] = archive ? parts.slice(1) : parts;
  if (previous && previous.hasAttribute("data-archive-view") !== archive) projectScroll = 0;
  const returnProject = route === "projects" ? projectId : null;
  const previousStart = returnProject ? projectStartOffset(previous, returnProject) : null;
  const alignProject = returnProject && (previous?.dataset.returnProject !== returnProject ||
    previousStart === null || Math.abs(projectScroll - previousStart) < 1);
  const project = Object.hasOwn(workspace.projects, projectId) && workspace.projects[projectId];
  const task = project && Object.hasOwn(project.tasks, taskId) && project.tasks[taskId];
  const projects = projectEntries(workspace, archive);
  const chartProject = projects.find(([id]) => id === taskId);
  const editableProject = route === "project" && (project || projects.find(([id]) => id === projectId)?.[1]);
  let view;
  let fitGantt;
  if (route === "task" && task) {
    view = detail(task, ["projects", projectId, "tasks", taskId], prefix);
  } else if (editableProject) {
    view = detail(editableProject, ["projects", projectId], prefix);
  } else if (route === "gantt" && projectId === "all") {
    ({ chart: view, fit: fitGantt } = gantt(archive ? projects : projects.filter(([, item]) => !isBlankProject(item)), true, chartProject?.[0], prefix));
  } else if (route === "gantt" && projectId === "project" && chartProject) {
    ({ chart: view, fit: fitGantt } = gantt([chartProject], false, chartProject[0], prefix));
  } else {
    view = projectBoard(projects, prefix);
  }
  $("view").replaceChildren(view);
  fitGantt?.();
  const strip = view.querySelector(".projects");
  if (strip) {
    strip.toggleAttribute("data-archive-view", archive);
    const start = returnProject ? projectStartOffset(strip, returnProject) : null;
    if (start !== null) {
      strip.dataset.returnProject = returnProject;
      if (start + strip.clientWidth > strip.scrollWidth) {
        strip.style.setProperty("--project-scroll-end", (start + strip.clientWidth - 1) + "px");
      }
      if (alignProject) projectScroll = start;
    }
    strip.scrollLeft = projectScroll;
  }
  const chart = view.querySelector(".gantt-scroll");
  if (chart && visibleDay !== null) {
    const newFirst = Number(chart.firstElementChild.dataset.ganttFirst);
    const newDayWidth = chart.querySelector(".gantt-date").getBoundingClientRect().width;
    chart.scrollTo((visibleDay - newFirst) / 86400000 * newDayWidth, ganttTop);
  }
}

function showSyncControls() {
  $("credentials").hidden = Boolean(userId);
  $("connect-button").hidden = Boolean(userId);
  $("disconnect").hidden = !userId;
  $("disconnect").disabled = syncing;
  $("export-pending").hidden = !pending.length;
  const syncLink = $("sync-prompt");
  const localChanges = !userId && pending.length > 0;
  syncLink.hidden = !sessionReady || (Boolean(userId) && !syncProblem);
  syncLink.textContent = userId ? "Check project sync" :
    localChanges ? "Sign in to sync your edits" : "Sign in to load your projects";
}

function editingView(element) {
  return $("view").contains(element) && (element.matches("input, textarea") || element.closest(".note-panel"));
}

function refreshWorkspaceView() {
  const active = document.activeElement;
  if ($("view").querySelector("[data-project-dragging], [data-task-dragging], [data-gantt-dragging], [data-gantt-row-dragging]")) {
    needsRender = true;
  } else if (active.matches(".new-task")) {
    const { id, selectionStart, selectionEnd } = active;
    render();
    const input = $(id);
    if (input) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(selectionStart, selectionEnd);
    }
  } else if (editingView(active)) {
    needsRender = true;
  } else {
    render();
  }
}

function queueSync() {
  if (!userId || syncTimer !== undefined) return;
  syncTimer = setTimeout(() => {
    syncTimer = undefined;
    sync();
  }, 80);
}

function watchWorkspace() {
  const previous = workspaceChannel;
  workspaceChannel = undefined;
  realtimeReady = false;
  if (previous) cloud.removeChannel(previous);
  lastRevision = 0;
  if (!userId) return;
  const owner = userId;
  const channel = cloud.channel("pm04-workspace-" + owner).on("postgres_changes", {
    event: "UPDATE", schema: "public", table: "pm04_workspaces", filter: "user_id=eq." + owner
  }, ({ new: row }) => {
    if (workspaceChannel === channel && Number(row.revision) > lastRevision) queueSync();
  });
  workspaceChannel = channel;
  channel.subscribe((status) => {
    if (workspaceChannel !== channel) return;
    realtimeReady = status === "SUBSCRIBED";
    if (realtimeReady) queueSync();
  });
}

async function sync() {
  if (!userId) return false;
  if (syncing) {
    syncAgain = true;
    return false;
  }
  const owner = userId;
  syncing = true;
  lastSyncAttempt = Date.now();
  showSyncControls();
  $("status").textContent = "Syncing…";
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data: row, error } = await cloud.from("pm04_workspaces")
        .select("content,revision").eq("user_id", owner).maybeSingle();
      if (error) throw error;
      if (!row) throw new Error("This account has no pm04 workspace. Sign in with your PM03 account.");
      const remote = row.content;
      let revision = row.revision;
      const batch = pending.slice();
      const recovered = new Set(remote.recoveredChanges || []);
      const changes = batch.filter((operation) => !recovered.has(operation.recoveryId));
      for (const operation of changes) apply(remote, operation);
      if (changes.length) {
        const { data: savedRow, error: updateError } = await cloud.from("pm04_workspaces")
          .update({ content: remote, revision: row.revision + 1 })
          .eq("user_id", owner).eq("revision", row.revision).select("revision").maybeSingle();
        if (updateError) throw updateError;
        if (!savedRow) continue;
        revision = savedRow.revision;
      }
      lastRevision = Number(revision);
      pending.splice(0, batch.length);
      for (const operation of pending) apply(remote, operation);
      if (JSON.stringify(workspace) !== JSON.stringify(remote)) {
        workspace = remote;
        refreshWorkspaceView();
      }
      persist();
      syncProblem = false;
      $("status").textContent = "Connected";
      if (pending.length) queueSync();
      return true;
    }
    throw new Error("The workspace changed during sync. Sync will retry.");
  } catch (error) {
    syncProblem = true;
    $("status").textContent = error.message;
    return false;
  } finally {
    syncing = false;
    showSyncControls();
    if (syncAgain) {
      syncAgain = false;
      queueSync();
    }
  }
}

function navigate() {
  render();
  if (location.hash === "#sync") {
    showSyncControls();
    if (!$("settings").open) $("settings").showModal();
    if (userId) sync();
  } else if ($("settings").open) {
    $("settings").close();
  }
}
$("export-pending").onclick = () => {
  for (const operation of pending) operation.recoveryId ||= crypto.randomUUID();
  persist();
  const file = new Blob([JSON.stringify(pending)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  node("a", { href: url, download: "pm04-unsynced-changes.json" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$("connect").onsubmit = async (event) => {
  event.preventDefault();
  $("connect-button").disabled = true;
  $("status").textContent = "Signing in…";
  try {
    const { data, error } = await cloud.auth.signInWithPassword({
      email: $("email").value.trim(), password: $("password").value
    });
    if (error) throw error;
    userId = data.user.id;
    const connected = await sync();
    watchWorkspace();
    if (connected) $("settings").close();
  } catch (error) {
    $("status").textContent = error.message;
  } finally {
    $("password").value = "";
    $("connect-button").disabled = false;
    showSyncControls();
  }
};
$("disconnect").onclick = async () => {
  const signedOut = await cloud.auth.signOut({ scope: "local" });
  if (signedOut.error) {
    $("status").textContent = signedOut.error.message;
    return;
  }
  userId = null;
  watchWorkspace();
  syncProblem = false;
  $("status").textContent = "Disconnected";
  showSyncControls();
};
$("close").onclick = () => $("settings").close();
$("settings").addEventListener("close", () => {
  if (location.hash === "#sync") history.replaceState(null, "", location.pathname + location.search);
});
window.addEventListener("hashchange", navigate);
window.addEventListener("resize", () => {
  if (!$("view").querySelector(".gantt-view") || document.documentElement.clientWidth === ganttViewportWidth) return;
  if ($("view").querySelector("[data-gantt-dragging], [data-gantt-row-dragging]")) needsRender = true;
  else render();
});
window.addEventListener("focus", () => sync());
window.addEventListener("online", () => sync());
document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
document.addEventListener("focusout", () => {
  if (needsRender) window.setTimeout(() => {
    const active = document.activeElement;
    if (needsRender && !editingView(active)) render();
  }, 0);
});
setInterval(() => {
  if (!document.hidden && !syncing && (!realtimeReady || Date.now() - lastSyncAttempt >= 20000)) sync();
}, 3000);
let lastDay = new Date().toDateString();
setInterval(() => {
  const day = new Date().toDateString();
  if (day !== lastDay && !editingView(document.activeElement)) {
    lastDay = day;
    render();
  }
}, 30000);
$("status").textContent = "Connect this device";
navigate();
cloud.auth.getSession().then(({ data, error }) => {
  sessionReady = true;
  if (error) {
    $("status").textContent = error.message;
    showSyncControls();
    return;
  }
  userId = data.session?.user.id || null;
  showSyncControls();
  if (userId) {
    watchWorkspace();
    sync();
  }
});
