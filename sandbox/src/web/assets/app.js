(() => {
  'use strict';

  // Match AuditLog's transient retention; persisted history and receipts are unaffected.
  const MAX_EXECUTIONS = 2_048;
  const MAX_EVENTS = 65_536;
  const AUTH_REJECTED_CLOSE_CODE = 4401;
  let renderFrame = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;

  const executionSearchCache = new WeakMap();
  const eventSearchCache = new WeakMap();

  const state = {
    executions: new Map(),
    events: new Map(),
    eventsByExecution: new Map(),
    selectedExecutionId: null,
    selectedEventSequence: null,
    selectedCommand: false,
    follow: true,
    showSystemFiles: false,
    detailPayload: '',
    detailInput: '',
    detailOutput: '',
    loadedOutputs: new Map(),
    loadingOutputs: new Set(),
    collapsedNodes: new Set(),
    socket: null,
  };

  const elements = {
    connection: document.querySelector('.connection'),
    connectionLabel: document.querySelector('#connection-label'),
    search: document.querySelector('#search'),
    eventTotal: document.querySelector('#event-total'),
    executionList: document.querySelector('#execution-list'),
    clearExecutions: document.querySelector('#clear-executions'),
    selectedCommand: document.querySelector('#selected-command'),
    selectedStatus: document.querySelector('#selected-status'),
    selectedCwd: document.querySelector('#selected-cwd'),
    selectedRunId: document.querySelector('#selected-run-id'),
    monitoringMode: document.querySelector('#monitoring-mode'),
    processCount: document.querySelector('#process-count'),
    fileCount: document.querySelector('#file-count'),
    hostCount: document.querySelector('#host-count'),
    duration: document.querySelector('#duration'),
    workspace: document.querySelector('.workspace'),
    sidebar: document.querySelector('.sidebar'),
    inspector: document.querySelector('.inspector'),
    sidebarResizer: document.querySelector('[data-resizer="sidebar"]'),
    inspectorResizer: document.querySelector('[data-resizer="inspector"]'),
    content: document.querySelector('#content'),
    timeline: document.querySelector('#timeline-rows'),
    follow: document.querySelector('#follow'),
    systemFiles: document.querySelector('#system-files'),
    detailEmpty: document.querySelector('#event-detail-empty'),
    detailContent: document.querySelector('#event-detail-content'),
    detailBadge: document.querySelector('#detail-badge'),
    detailTitle: document.querySelector('#detail-title'),
    detailPrimaryLabel: document.querySelector('#detail-primary-label'),
    detailPrimary: document.querySelector('#detail-primary'),
    detailPid: document.querySelector('#detail-pid'),
    detailPpid: document.querySelector('#detail-ppid'),
    detailRunId: document.querySelector('#detail-run-id'),
    detailOwnershipBlock: document.querySelector('#detail-ownership-block'),
    detailOwnership: document.querySelector('#detail-ownership'),
    detailWorkingDirectoryBlock: document.querySelector('#detail-working-directory-block'),
    detailWorkingDirectory: document.querySelector('#detail-working-directory'),
    detailInputBlock: document.querySelector('#detail-input-block'),
    detailInput: document.querySelector('#detail-input'),
    detailOutputBlock: document.querySelector('#detail-output-block'),
    detailOutput: document.querySelector('#detail-output'),
    detailPayload: document.querySelector('#detail-payload'),
    copyEvent: document.querySelector('#copy-event'),
    copyInput: document.querySelector('#copy-input'),
    copyOutput: document.querySelector('#copy-output'),
  };

  const create = (tag, className, text) => {
    const value = document.createElement(tag);
    if (className) value.className = className;
    if (text !== undefined) value.textContent = text;
    return value;
  };

  const shortId = (value) => (value ? value.slice(0, 8) : '—');
  const eventKey = (event) => event.execution_id + ':' + event.sequence;
  const statusText = (value) => (value || 'unknown').replaceAll('_', ' ');
  const socketOpen = (socket) =>
    Boolean(socket && (typeof socket.readyState !== 'number' || socket.readyState === 1));
  const currentQuery = () => elements.search.value.trim().toLocaleLowerCase();
  const formatTime = (value) =>
    new Date(value).toLocaleTimeString([], {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  const formatDuration = (value) => {
    if (!Number.isFinite(value) || value < 0) return '—';
    if (value < 1000) return Math.round(value) + ' ms';
    return (value / 1000).toFixed(value < 10000 ? 1 : 0) + ' s';
  };
  const empty = () =>
    document.querySelector('#empty-template').content.firstElementChild.cloneNode(true);

  const VIEWER_TOKEN_STORAGE_KEY = 'cbx_sandbox_viewer_token';

  function readStoredToken() {
    try {
      return window.sessionStorage.getItem(VIEWER_TOKEN_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  }

  function writeStoredToken(token) {
    try {
      if (token) window.sessionStorage.setItem(VIEWER_TOKEN_STORAGE_KEY, token);
      else window.sessionStorage.removeItem(VIEWER_TOKEN_STORAGE_KEY);
    } catch {
      // sessionStorage may be restricted in hardened browser environments.
    }
  }

  function consumeViewerToken() {
    const params = new URLSearchParams(location.hash.slice(1));
    const fragmentToken = params.get('token') || '';
    if (fragmentToken) {
      writeStoredToken(fragmentToken);
      params.delete('token');
      const remainingHash = params.toString();
      const nextUrl =
        location.pathname + location.search + (remainingHash ? '#' + remainingHash : '');
      try {
        window.history.replaceState(null, '', nextUrl);
      } catch {
        location.hash = remainingHash;
      }
      return fragmentToken;
    }
    return readStoredToken();
  }

  function setConnection(status, label) {
    elements.connection.className = 'connection' + (status ? ' ' + status : '');
    elements.connectionLabel.textContent = label;
  }

  function connect(token) {
    if (!token) {
      setConnection('error', 'MISSING TOKEN');
      return;
    }
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(protocol + '//' + location.host + '/ws');
    state.socket = socket;
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'auth', token })));
    socket.addEventListener('message', (message) => {
      let update;
      try {
        update = JSON.parse(message.data);
      } catch {
        return;
      }
      if (!update || typeof update !== 'object') return;
      if (update.type === 'error') {
        if (update.execution_id) {
          state.loadingOutputs.delete(update.execution_id);
          return;
        }
        setConnection('error', update.message || 'REQUEST FAILED');
        return;
      }
      reconnectAttempt = 0;
      if (update.type === 'snapshot') applySnapshot(update.snapshot);
      else if (update.type === 'execution') applyExecution(update.execution);
      else if (update.type === 'event') applyEvent(update.event);
      else if (update.type === 'output') applyOutput(update);
      else if (update.type === 'executions_cleared') applyExecutionsCleared();
      setConnection('live', 'LIVE');
    });
    socket.addEventListener('close', (event) => {
      if (state.socket !== socket) return;
      state.socket = null;
      elements.clearExecutions.disabled = true;
      if (event?.code === AUTH_REJECTED_CLOSE_CODE) {
        writeStoredToken('');
        setConnection('error', 'UNAUTHORIZED');
        return;
      }
      setConnection('', 'RECONNECTING');
      const delay = Math.min(1000 * 2 ** reconnectAttempt, 15000);
      reconnectAttempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect(token);
      }, delay);
    });
    socket.addEventListener('error', () => setConnection('error', 'CONNECTION ERROR'));
  }

  function indexEvent(event) {
    let bucket = state.eventsByExecution.get(event.execution_id);
    if (!bucket) {
      bucket = new Map();
      state.eventsByExecution.set(event.execution_id, bucket);
    }
    bucket.set(event.sequence, event);
  }

  function unindexEvent(event) {
    const bucket = state.eventsByExecution.get(event.execution_id);
    if (!bucket) return;
    if (bucket.get(event.sequence) === event) {
      bucket.delete(event.sequence);
      if (bucket.size === 0) state.eventsByExecution.delete(event.execution_id);
    }
  }

  function applySnapshot(snapshot) {
    state.executions = new Map(snapshot.executions.map((item) => [item.id, item]));
    state.events = new Map();
    state.eventsByExecution = new Map();
    for (const item of snapshot.events) {
      state.events.set(eventKey(item), item);
      indexEvent(item);
    }
    state.loadingOutputs.clear();
    for (const id of state.loadedOutputs.keys()) {
      if (!state.executions.has(id)) state.loadedOutputs.delete(id);
    }
    ensureSelection();
    render();
  }

  function applyExecution(execution) {
    const isNew = !state.executions.has(execution.id);
    state.executions.set(execution.id, execution);
    state.loadedOutputs.delete(execution.id);
    state.loadingOutputs.delete(execution.id);
    trimOldest(state.executions, MAX_EXECUTIONS);
    for (const id of state.loadedOutputs.keys()) {
      if (!state.executions.has(id)) state.loadedOutputs.delete(id);
    }
    if (state.selectedExecutionId === null || (isNew && state.follow)) {
      selectExecution(execution.id, false);
    }
    scheduleRender();
  }

  function applyEvent(event) {
    state.events.set(eventKey(event), event);
    indexEvent(event);
    trimOldestEvents(MAX_EVENTS);
    scheduleRender();
  }

  function trimOldest(records, limit) {
    while (records.size > limit) records.delete(records.keys().next().value);
  }

  function trimOldestEvents(limit) {
    while (state.events.size > limit) {
      const oldestKey = state.events.keys().next().value;
      const evicted = state.events.get(oldestKey);
      state.events.delete(oldestKey);
      if (evicted) unindexEvent(evicted);
    }
  }

  function scheduleRender() {
    if (renderFrame !== null) return;
    renderFrame = requestAnimationFrame(() => {
      renderFrame = null;
      render();
    });
  }

  function applyOutput(update) {
    state.loadingOutputs.delete(update.execution_id);
    state.loadedOutputs.set(update.execution_id, {
      stdout: update.stdout ?? '',
      stderr: update.stderr ?? '',
      stdout_truncated: update.stdout_truncated ?? false,
      stderr_truncated: update.stderr_truncated ?? false,
    });
    if (state.selectedCommand && state.selectedExecutionId === update.execution_id) {
      renderInspector();
    }
  }

  function applyExecutionsCleared() {
    state.executions.clear();
    state.events.clear();
    state.eventsByExecution.clear();
    state.loadedOutputs.clear();
    state.loadingOutputs.clear();
    state.collapsedNodes.clear();
    state.selectedExecutionId = null;
    state.selectedEventSequence = null;
    state.selectedCommand = false;
    render();
  }

  function sortedExecutions() {
    return [...state.executions.values()].sort(
      (left, right) => right.started_at_ms - left.started_at_ms,
    );
  }

  function ensureSelection() {
    if (state.selectedExecutionId && state.executions.has(state.selectedExecutionId)) return;
    state.selectedExecutionId = sortedExecutions()[0]?.id || null;
    state.selectedEventSequence = null;
    state.selectedCommand = false;
  }

  function selectExecution(id, rerender) {
    state.selectedExecutionId = id;
    state.selectedEventSequence = null;
    state.selectedCommand = false;
    if (rerender !== false) render();
  }

  function activeExecution() {
    ensureSelection();
    return state.selectedExecutionId
      ? state.executions.get(state.selectedExecutionId) || null
      : null;
  }

  function eventsForExecution(executionId) {
    const bucket = state.eventsByExecution.get(executionId);
    if (!bucket || bucket.size === 0) return [];
    return [...bucket.values()].sort(
      (left, right) => left.timestamp_ms - right.timestamp_ms || left.sequence - right.sequence,
    );
  }

  function visibleEvents(execution, events) {
    const boundary = execution?.user_command_started_at_ms;
    if (!Number.isFinite(boundary)) return events;
    const rootPid = inferRootIdentity(execution, events).pid;
    const hiddenProcessIds = new Set(
      events
        .filter(
          (event) =>
            event.kind === 'process' &&
            Number.isFinite(event.pid) &&
            event.pid !== rootPid &&
            event.timestamp_ms < boundary,
        )
        .map((event) => event.pid),
    );
    let changed = true;
    while (changed) {
      changed = false;
      for (const event of events) {
        if (
          event.kind !== 'process' ||
          !Number.isFinite(event.pid) ||
          event.pid === rootPid ||
          !hiddenProcessIds.has(event.ppid) ||
          hiddenProcessIds.has(event.pid)
        ) {
          continue;
        }
        hiddenProcessIds.add(event.pid);
        changed = true;
      }
    }
    return events.filter(
      (event) =>
        event.timestamp_ms >= boundary &&
        (!Number.isFinite(event.pid) || !hiddenProcessIds.has(event.pid)),
    );
  }

  function activeVisibleEvents(execution = activeExecution()) {
    return execution ? visibleEvents(execution, eventsForExecution(execution.id)) : [];
  }

  function executionSearchText(execution) {
    let cached = executionSearchCache.get(execution);
    if (cached === undefined) {
      cached = [
        execution.id,
        execution.command,
        execution.cwd,
        execution.status,
        execution.exit_code,
        execution.pid,
        execution.ppid,
        execution.stdout,
        execution.stderr,
      ]
        .filter((part) => part !== null && part !== undefined && part !== '')
        .join('\n')
        .toLocaleLowerCase();
      executionSearchCache.set(execution, cached);
    }
    return cached;
  }

  function eventSearchText(event) {
    let cached = eventSearchCache.get(event);
    if (cached === undefined) {
      cached = [
        event.execution_id,
        event.kind,
        event.event,
        event.pid,
        event.ppid,
        event.executable,
        event.operation,
        Array.isArray(event.arguments) ? event.arguments.join(' ') : '',
        event.current_dir,
        event.status,
        event.error_code,
        event.error_message,
        event.path,
        event.access,
        event.host,
        event.ip,
        event.port,
        event.result,
      ]
        .filter((part) => part !== null && part !== undefined && part !== '')
        .join('\n')
        .toLocaleLowerCase();
      eventSearchCache.set(event, cached);
    }
    return cached;
  }

  function executionMatchesQuery(execution, query) {
    return !query || executionSearchText(execution).includes(query);
  }

  function eventMatchesQuery(event, query) {
    return !query || eventSearchText(event).includes(query);
  }

  function processNodeMatchesQuery(node, query) {
    if (!query) return true;
    if (node.primaryEvent && eventSearchText(node.primaryEvent).includes(query)) return true;
    const ownText = [node.executable, node.pid, node.ppid]
      .filter((part) => part !== null && part !== undefined && part !== '')
      .join(' ')
      .toLocaleLowerCase();
    return ownText.includes(query);
  }

  function isSystemFile(event) {
    if (event.kind !== 'file') return false;
    return /^\/(System|Library|usr\/lib|private\/var\/db)(\/|$)/.test(event.path || '');
  }

  function render() {
    if (renderFrame !== null) cancelAnimationFrame(renderFrame);
    renderFrame = null;
    ensureSelection();
    for (const id of state.collapsedNodes) {
      const retained = id.startsWith('command:')
        ? state.executions.has(id.slice('command:'.length))
        : state.events.has(id.slice('process:'.length));
      if (!retained) state.collapsedNodes.delete(id);
    }
    const shouldFollow = state.follow && nearBottom();
    const query = currentQuery();
    const execution = activeExecution();
    const events = activeVisibleEvents(execution);
    const processes = processIndex(events);
    renderExecutions(query);
    renderSummary(execution, events);
    renderTimeline(execution, events, processes, query);
    renderInspector(execution, events, processes);
    elements.eventTotal.textContent =
      state.events.size + (state.events.size === 1 ? ' event' : ' events');
    if (shouldFollow) {
      elements.content.scrollTop = elements.content.scrollHeight;
    }
  }

  function renderExecutions(query = currentQuery()) {
    const rows = [];
    let group = '';
    for (const execution of sortedExecutions()) {
      if (!executionMatchesQuery(execution, query)) continue;
      const nextGroup = dayLabel(execution.started_at_ms);
      if (nextGroup !== group) {
        group = nextGroup;
        rows.push(create('div', 'execution-group', group));
      }
      const button = create(
        'button',
        'execution' + (execution.id === state.selectedExecutionId ? ' active' : ''),
      );
      button.type = 'button';
      button.addEventListener('click', () => selectExecution(execution.id));
      const title = create('div', 'execution-title');
      const command = create('span', 'execution-command');
      command.append(
        create('i', 'state-dot ' + execution.status),
        document.createTextNode(execution.command),
      );
      title.append(
        command,
        create('span', 'status ' + execution.status, statusText(execution.status)),
      );
      const duration = execution.duration_ms ?? Math.max(0, Date.now() - execution.started_at_ms);
      const firstMeta = create('div', 'execution-meta');
      const timing = create('span', 'execution-timing');
      timing.append(
        timestampElement(execution.started_at_ms, 'execution-start-time'),
        document.createTextNode('· ' + formatDuration(duration)),
      );
      firstMeta.append(
        timing,
        create(
          'span',
          '',
          execution.exit_code === null
            ? statusText(execution.status)
            : 'code ' + execution.exit_code,
        ),
      );
      const secondMeta = create('div', 'execution-meta');
      secondMeta.append(
        create('span', '', execution.cwd || 'default working directory'),
        create('span', '', 'Run ' + shortId(execution.id)),
      );
      button.append(title, firstMeta, secondMeta);
      rows.push(button);
    }
    elements.clearExecutions.disabled = state.executions.size === 0 || !socketOpen(state.socket);
    elements.executionList.replaceChildren(...(rows.length ? rows : [empty()]));
  }

  function dayLabel(timestamp) {
    const date = new Date(timestamp);
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === today.toDateString()) return 'Today';
    if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return date.toLocaleDateString();
  }

  function renderSummary(execution = activeExecution(), events = activeVisibleEvents(execution)) {
    if (!execution) {
      elements.selectedCommand.textContent = 'No execution selected';
      elements.selectedStatus.textContent = 'idle';
      elements.selectedStatus.className = 'status';
      elements.selectedCwd.textContent = 'default working directory';
      elements.selectedRunId.textContent = '—';
      setMonitoringMode('Command only', true);
      elements.processCount.textContent = '0';
      elements.fileCount.textContent = '0';
      elements.hostCount.textContent = '0';
      elements.duration.textContent = '0 ms';
      return;
    }
    const processIds = new Set(events.map((event) => event.pid).filter(Number.isFinite));
    const hosts = new Set(
      events
        .filter((event) => event.kind === 'network')
        .map((event) => event.host || event.ip)
        .filter(Boolean),
    );
    elements.selectedCommand.textContent = execution.command;
    elements.selectedStatus.textContent = statusText(execution.status);
    elements.selectedStatus.className = 'status ' + execution.status;
    elements.selectedCwd.textContent = execution.cwd || 'default working directory';
    elements.selectedRunId.textContent = shortId(execution.id);
    if (events.length > 0) setMonitoringMode('Agora telemetry', false);
    else if (execution.status === 'running') setMonitoringMode('Waiting for telemetry', false);
    else setMonitoringMode('Command only', true);
    elements.processCount.textContent = String(processIds.size);
    elements.fileCount.textContent = String(events.filter((event) => event.kind === 'file').length);
    elements.hostCount.textContent = String(hosts.size);
    elements.duration.textContent = formatDuration(
      execution.duration_ms ?? Math.max(0, Date.now() - execution.started_at_ms),
    );
  }

  function setMonitoringMode(label, commandOnly) {
    elements.monitoringMode.textContent = label;
    elements.monitoringMode.className = 'monitoring-mode' + (commandOnly ? ' command-only' : '');
  }

  function renderTimeline(
    execution = activeExecution(),
    events = activeVisibleEvents(execution),
    processes = processIndex(events),
    query = currentQuery(),
  ) {
    if (!execution) {
      elements.timeline.replaceChildren(empty());
      return;
    }
    const root = pruneTimelineTree(buildTimelineTree(execution, events), true, query);
    const rows = [];
    if (root) renderTimelineNode(root, 1, rows, processes);
    elements.timeline.replaceChildren(...(rows.length ? rows : [empty()]));
  }

  function inferRootIdentity(execution, events) {
    const pids = new Set(events.map((event) => event.pid).filter(Number.isFinite));
    const parent = events
      .filter((event) => event.kind === 'process' && Number.isFinite(event.ppid))
      .map((event) => event.ppid)
      .find((pid) => pids.has(pid));
    const pid = execution.pid ?? parent ?? events[0]?.pid ?? null;
    const process = events.find((event) => event.kind === 'process' && event.pid === pid);
    return { pid, ppid: execution.ppid ?? process?.ppid ?? null };
  }

  function createsCycle(node, candidateParent, parents) {
    let cursor = candidateParent;
    const seen = new Set([node]);
    while (cursor) {
      if (seen.has(cursor)) return true;
      seen.add(cursor);
      cursor = parents.get(cursor) || null;
    }
    return false;
  }

  function buildTimelineTree(execution, events) {
    const ordered = [...events].sort(
      (left, right) => left.timestamp_ms - right.timestamp_ms || left.sequence - right.sequence,
    );
    const identity = inferRootIdentity(execution, ordered);
    const root = {
      id: 'command:' + execution.id,
      type: 'command',
      execution,
      primaryEvent: null,
      pid: identity.pid,
      ppid: identity.ppid,
      executable: execution.command,
      timestamp: execution.started_at_ms,
      sequence: 0,
      children: [],
      root: true,
    };
    const processes = new Map();
    const eventNodes = new Map();

    for (const event of ordered) {
      if (event.kind !== 'process') continue;
      if (event.pid === root.pid) {
        eventNodes.set(eventKey(event), root);
        continue;
      }
      let node = processes.get(event.pid);
      const executable = event.executable || 'Process ' + event.pid;
      if (!node) {
        node = {
          id: 'process:' + execution.id + ':' + event.sequence,
          type: 'command',
          execution,
          primaryEvent: event,
          pid: event.pid,
          ppid: event.ppid ?? null,
          executable,
          timestamp: event.timestamp_ms,
          sequence: event.sequence,
          processEvents: [],
          children: [],
        };
        processes.set(event.pid, node);
      }
      node.processEvents.push(event);
      if (event.event === 'exec') {
        node.primaryEvent = event;
        node.executable = executable;
        node.ppid = event.ppid ?? node.ppid;
      }
      eventNodes.set(eventKey(event), node);
    }

    const parents = new Map();
    for (const node of processes.values()) {
      let parent = node.ppid === root.pid ? root : (processes.get(node.ppid) ?? root);
      if (createsCycle(node, parent, parents)) {
        parent = root;
      }
      parents.set(node, parent);
      parent.children.push(node);
    }

    for (const event of ordered) {
      if (event.kind === 'process') {
        const node = eventNodes.get(eventKey(event));
        if (node === root) {
          node.children.push(eventLeaf(event));
          continue;
        }
        if (node?.primaryEvent === event) continue;
        node?.children.push(eventLeaf(event));
      } else {
        const unmatched = hasUnmatchedPid(event, root.pid, processes);
        const owner = unmatched || event.pid === root.pid ? root : processes.get(event.pid);
        owner.children.push(eventLeaf(event, unmatched));
      }
    }
    sortTreeChildren(root);
    return root;
  }

  function eventLeaf(event, unmatched = false) {
    return {
      id: 'event:' + eventKey(event),
      type: 'event',
      event,
      unmatched,
      timestamp: event.timestamp_ms,
      sequence: event.sequence,
      children: [],
    };
  }

  function hasUnmatchedPid(event, rootPid, processes) {
    return event.kind !== 'process' && event.pid !== rootPid && !processes.has(event.pid);
  }

  function sortTreeChildren(node) {
    node.children.sort(
      (left, right) => left.timestamp - right.timestamp || left.sequence - right.sequence,
    );
    for (const child of node.children) sortTreeChildren(child);
  }

  function pruneTimelineTree(node, isRoot, query) {
    if (node.type === 'event') {
      if (!state.showSystemFiles && isSystemFile(node.event)) return null;
      return eventMatchesQuery(node.event, query) ? node : null;
    }
    const children = node.children
      .map((child) => pruneTimelineTree(child, false, query))
      .filter(Boolean);
    if (!isRoot && query && !processNodeMatchesQuery(node, query) && children.length === 0) {
      return null;
    }
    return { ...node, children };
  }

  function renderTimelineNode(node, level, rows, processes) {
    if (node.type === 'command') {
      rows.push(commandRow(node, level));
      if (state.collapsedNodes.has(node.id)) return;
    } else {
      rows.push(eventRow(node, processes, level));
    }
    for (const child of node.children) renderTimelineNode(child, level + 1, rows, processes);
  }

  function commandRow(node, level) {
    const execution = node.execution;
    const root = node.root === true;
    const selected = root
      ? state.selectedCommand
      : node.primaryEvent?.sequence === state.selectedEventSequence;
    const row = create(
      'button',
      'event-row command-row' + (root ? ' root-command' : '') + (selected ? ' selected' : ''),
    );
    row.type = 'button';
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-level', String(level));
    row.dataset.treeId = node.id;
    row.style.setProperty('--depth', String(level - 1));
    row.setAttribute('aria-expanded', String(!state.collapsedNodes.has(node.id)));
    row.addEventListener('click', () => {
      if (root || node.primaryEvent) {
        state.selectedCommand = root;
        state.selectedEventSequence = root ? null : node.primaryEvent.sequence;
      }
      if (state.collapsedNodes.has(node.id)) state.collapsedNodes.delete(node.id);
      else state.collapsedNodes.add(node.id);
      render();
    });
    const main = create('span', 'event-main');
    const label = create('span', 'event-label', node.executable);
    label.title = node.executable;
    main.append(
      create('span', 'tree-chevron', state.collapsedNodes.has(node.id) ? '▶' : '▼'),
      create('span', 'badge ' + (root ? 'command' : 'process'), root ? 'COMMAND' : 'EXEC'),
      label,
    );
    const identity = 'PID ' + (node.pid ?? '—') + ' · PPID ' + (node.ppid ?? '—');
    row.append(
      main,
      create('span', 'event-detail', identity + (root ? ' · ' + statusText(execution.status) : '')),
      eventTime(node.timestamp),
    );
    return row;
  }

  function eventTime(timestamp) {
    return timestampElement(timestamp, 'event-time');
  }

  function timestampElement(timestamp, className) {
    const time = create('time', className, formatTime(timestamp));
    time.dateTime = new Date(timestamp).toISOString();
    return time;
  }

  function eventRow(node, processes, level) {
    const event = node.event;
    const description = eventDescription(event, processes);
    const row = create(
      'button',
      'event-row' +
        (node.unmatched ? ' unmatched' : '') +
        (event.sequence === state.selectedEventSequence ? ' selected' : ''),
    );
    row.type = 'button';
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-level', String(level));
    row.style.setProperty('--depth', String(level - 1));
    row.addEventListener('click', () => {
      state.selectedEventSequence = event.sequence;
      state.selectedCommand = false;
      render();
    });
    const main = create('span', 'event-main');
    main.append(
      create('span', 'tree-chevron spacer', '▶'),
      create('span', 'badge ' + event.kind, description.badge),
      create('span', 'event-label', description.primary),
    );
    row.append(
      main,
      create(
        'span',
        'event-detail',
        description.secondary + (node.unmatched ? ' · UNMATCHED PID' : ''),
      ),
      eventTime(event.timestamp_ms),
    );
    return row;
  }

  function processIndex(events) {
    const processes = new Map();
    for (const event of events) {
      if (event.executable && !processes.has(event.pid)) processes.set(event.pid, event);
    }
    for (const event of events) {
      if (event.kind === 'process' && event.executable) processes.set(event.pid, event);
    }
    return processes;
  }

  function eventDescription(event, processes) {
    if (event.kind === 'process') {
      return {
        badge: event.event === 'exec' ? 'EXEC' : 'PROCESS',
        primary: event.executable || 'Process ' + event.pid,
        secondary: 'PID ' + event.pid + ' · PPID ' + (event.ppid ?? '—'),
      };
    }
    if (event.kind === 'file') {
      const owner = processes.get(event.pid);
      return {
        badge:
          event.event === 'open' ? 'FILE OPEN' : event.event === 'close' ? 'FILE CLOSE' : 'FILE',
        primary: event.path || 'Unknown path',
        secondary:
          (event.access || event.event || 'access') + ' · PID ' + event.pid + ownerSuffix(owner),
      };
    }
    const destination = event.host || event.ip || 'Unknown destination';
    const endpoint = [event.ip, event.port].filter(Boolean).join(':');
    return {
      badge: 'NETWORK',
      primary: destination,
      secondary:
        (endpoint || event.event || 'network') +
        ' · PID ' +
        event.pid +
        ownerSuffix(processes.get(event.pid)),
    };
  }

  function ownerSuffix(owner) {
    if (!owner || !owner.executable) return '';
    const pieces = owner.executable.split('/');
    return ' · ' + pieces[pieces.length - 1];
  }

  function renderInspector(
    execution = activeExecution(),
    events = activeVisibleEvents(execution),
    processes = processIndex(events),
  ) {
    if (state.selectedCommand && execution) {
      renderCommandInspector(execution, events);
      return;
    }
    const event = events.find((candidate) => candidate.sequence === state.selectedEventSequence);
    if (!event) {
      elements.detailEmpty.hidden = false;
      elements.detailContent.hidden = true;
      state.detailPayload = '';
      elements.detailOwnershipBlock.hidden = true;
      elements.detailWorkingDirectoryBlock.hidden = true;
      setInspectorIo('', '');
      return;
    }
    const owner = processes.get(event.pid);
    const description = eventDescription(event, processes);
    elements.detailEmpty.hidden = true;
    elements.detailContent.hidden = false;
    elements.detailBadge.className = 'badge ' + event.kind;
    elements.detailBadge.textContent = description.badge;
    elements.detailTitle.textContent = event.event || event.kind;
    elements.detailPrimaryLabel.textContent =
      event.kind === 'process' ? 'Executable' : event.kind === 'file' ? 'Path' : 'Destination';
    elements.detailPrimary.textContent = description.primary;
    elements.detailPid.textContent = String(event.pid ?? '—');
    elements.detailPpid.textContent = String(
      event.kind === 'process' ? (event.ppid ?? '—') : (owner?.ppid ?? '—'),
    );
    elements.detailRunId.textContent = shortId(event.execution_id);
    const processPids = new Set(
      events.filter((candidate) => candidate.kind === 'process').map((candidate) => candidate.pid),
    );
    const unmatched =
      execution && hasUnmatchedPid(event, inferRootIdentity(execution, events).pid, processPids);
    elements.detailOwnershipBlock.hidden = !unmatched;
    elements.detailOwnership.textContent = unmatched ? 'UNMATCHED PID' : '';
    elements.detailWorkingDirectoryBlock.hidden = true;
    if (event.kind === 'process' && (event.event === 'exec' || event.operation)) {
      setInspectorIo(
        JSON.stringify(
          {
            operation: event.operation ?? null,
            executable: event.executable,
            arguments: event.arguments ?? [],
            current_dir: event.current_dir ?? null,
          },
          null,
          2,
        ),
        JSON.stringify(
          {
            status: event.status ?? null,
            error_code: event.error_code ?? null,
            error_message: event.error_message ?? null,
          },
          null,
          2,
        ),
      );
    } else {
      setInspectorIo('', '');
    }
    state.detailPayload = JSON.stringify(event, null, 2);
    elements.detailPayload.textContent = state.detailPayload;
  }

  function renderCommandInspector(execution, events) {
    elements.detailEmpty.hidden = true;
    elements.detailContent.hidden = false;
    elements.detailBadge.className = 'badge command';
    elements.detailBadge.textContent = 'COMMAND';
    elements.detailTitle.textContent = statusText(execution.status);
    elements.detailPrimaryLabel.textContent = 'Command';
    elements.detailPrimary.textContent = execution.command;
    const identity = inferRootIdentity(execution, events);
    elements.detailPid.textContent = String(identity.pid ?? '—');
    elements.detailPpid.textContent = String(identity.ppid ?? '—');
    elements.detailRunId.textContent = shortId(execution.id);
    elements.detailOwnershipBlock.hidden = true;
    elements.detailOwnership.textContent = '';
    elements.detailWorkingDirectoryBlock.hidden = !execution.cwd;
    elements.detailWorkingDirectory.textContent = execution.cwd || 'default working directory';
    if (
      execution.output_preview &&
      !state.loadedOutputs.has(execution.id) &&
      !state.loadingOutputs.has(execution.id) &&
      socketOpen(state.socket)
    ) {
      state.loadingOutputs.add(execution.id);
      state.socket.send(JSON.stringify({ type: 'load_output', execution_id: execution.id }));
    }
    const loadedOutput = state.loadedOutputs.get(execution.id);
    const stdout = loadedOutput ? loadedOutput.stdout : (execution.stdout ?? '');
    const stderr = loadedOutput ? loadedOutput.stderr : (execution.stderr ?? '');
    const stdoutTruncated = loadedOutput
      ? loadedOutput.stdout_truncated
      : (execution.stdout_truncated ?? false);
    const stderrTruncated = loadedOutput
      ? loadedOutput.stderr_truncated
      : (execution.stderr_truncated ?? false);
    setInspectorIo(
      execution.command,
      JSON.stringify(
        {
          status: execution.status,
          exit_code: execution.exit_code,
          stdout,
          stderr,
          stdout_truncated: stdoutTruncated,
          stderr_truncated: stderrTruncated,
        },
        null,
        2,
      ),
    );
    state.detailPayload = JSON.stringify(execution, null, 2);
    elements.detailPayload.textContent = state.detailPayload;
  }

  function setInspectorIo(input, output) {
    state.detailInput = input;
    state.detailOutput = output;
    elements.detailInputBlock.hidden = !input;
    elements.detailOutputBlock.hidden = !output;
    elements.detailInput.textContent = input;
    elements.detailOutput.textContent = output;
  }

  function nearBottom() {
    return (
      elements.content.scrollHeight - elements.content.scrollTop - elements.content.clientHeight <
      80
    );
  }

  function installPanelResizer(handle, side) {
    const property = side === 'sidebar' ? '--sidebar-width' : '--inspector-width';
    const panel = side === 'sidebar' ? elements.sidebar : elements.inspector;
    const otherPanel = side === 'sidebar' ? elements.inspector : elements.sidebar;
    const minimum = side === 'sidebar' ? 220 : 240;
    const maximum = 520;
    const mainMinimum = 420;

    const updateAriaValue = () => {
      handle.setAttribute('aria-valuenow', String(Math.round(panel.getBoundingClientRect().width)));
    };
    requestAnimationFrame(updateAriaValue);

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const bounds = elements.workspace.getBoundingClientRect();
      const startClientX = event.clientX;
      const startWidth = panel.getBoundingClientRect().width;
      const resizerWidth =
        elements.sidebarResizer.getBoundingClientRect().width +
        elements.inspectorResizer.getBoundingClientRect().width;
      const availableMaximum = Math.max(
        minimum,
        Math.min(
          maximum,
          bounds.width - otherPanel.getBoundingClientRect().width - mainMinimum - resizerWidth,
        ),
      );
      handle.classList.add('active');
      document.body.classList.add('is-resizing');

      const move = (moveEvent) => {
        const requested =
          side === 'sidebar'
            ? startWidth + moveEvent.clientX - startClientX
            : startWidth - (moveEvent.clientX - startClientX);
        const width = Math.round(Math.min(availableMaximum, Math.max(minimum, requested)));
        elements.workspace.style.setProperty(property, width + 'px');
        handle.setAttribute('aria-valuenow', String(width));
      };
      const stop = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', stop);
        window.removeEventListener('pointercancel', stop);
        handle.classList.remove('active');
        document.body.classList.remove('is-resizing');
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
    });
  }

  installPanelResizer(elements.sidebarResizer, 'sidebar');
  installPanelResizer(elements.inspectorResizer, 'inspector');

  elements.search.addEventListener('input', render);
  elements.follow.addEventListener('click', () => {
    state.follow = !state.follow;
    elements.follow.classList.toggle('active', state.follow);
    if (state.follow) elements.content.scrollTop = elements.content.scrollHeight;
  });
  elements.systemFiles.addEventListener('click', () => {
    state.showSystemFiles = !state.showSystemFiles;
    elements.systemFiles.classList.toggle('active', state.showSystemFiles);
    render();
  });
  elements.content.addEventListener('scroll', () => {
    if (state.follow && !nearBottom()) {
      state.follow = false;
      elements.follow.classList.remove('active');
    }
  });
  elements.clearExecutions.addEventListener('click', () => {
    if (state.executions.size === 0 || !socketOpen(state.socket)) return;
    if (
      !window.confirm('Clear all execution tasks and events? Running commands are not stopped.')
    ) {
      return;
    }
    state.socket.send(JSON.stringify({ type: 'clear_executions' }));
  });

  async function copyDetail(text, button, idleLabel) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = '✓ Copied';
      window.setTimeout(() => {
        button.textContent = idleLabel;
      }, 1200);
    } catch {
      button.textContent = 'Copy unavailable';
    }
  }
  elements.copyInput.addEventListener('click', () =>
    copyDetail(state.detailInput, elements.copyInput, '▣ Copy input'),
  );
  elements.copyOutput.addEventListener('click', () =>
    copyDetail(state.detailOutput, elements.copyOutput, '▣ Copy output'),
  );
  elements.copyEvent.addEventListener('click', () =>
    copyDetail(state.detailPayload, elements.copyEvent, '▣ Copy JSON'),
  );
  window.setInterval(() => {
    const execution = activeExecution();
    if (execution?.status === 'running') {
      elements.duration.textContent = formatDuration(
        execution.duration_ms ?? Math.max(0, Date.now() - execution.started_at_ms),
      );
    }
  }, 1000);

  connect(consumeViewerToken());
})();
