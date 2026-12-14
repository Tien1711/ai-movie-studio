(() => {
  // Installation can attach the new worker to an existing document without
  // reloading the chat. Only run one poll loop per extension context.
  const workerVersion = globalThis.chrome?.runtime?.getManifest?.().version;
  if (workerVersion && globalThis.__studioMuseWorker === workerVersion) return;
  if (workerVersion) globalThis.__studioMuseWorker = workerVersion;
  const ROOT = '[data-hatch-composer-root]';
  const PREHYDRATION = '[data-hatch-composer-prehydration-input]';
  const TEXT_INPUT = 'textarea, input[type="text"], input:not([type])';
  const EDITABLE = TEXT_INPUT + ', [contenteditable], [data-lexical-editor="true"], [role="textbox"]';
  const ACTION_SLOT = '[data-hatch-composer-action-slot]';
  const ATTACH_CONTROL = 'input[type="file"], button[aria-label="Attach file"], button[aria-label="Đính kèm tệp"]';
  const MESSAGE = '[data-message-item]';
  const ASSISTANT = MESSAGE + '[data-message-role="assistant"]';
  const USER = MESSAGE + '[data-message-role="user"]';
  const STOP = '[data-testid="hatch-composer-stop-button"]';
  const ERR = '[data-testid="assistant-response-error-notice"]';
  const APPROVAL = '[data-hatch-composer-approval-stack]';
  const tab = crypto.randomUUID();
  // An old composer may echo a send locally after the Muse session has gone idle.
  // Offer a one-time refresh only when Studio actually has new work for this tab.
  let lastWorkAt = Date.now();
  const delay = milliseconds => {
    if (milliseconds >= 200 && document.visibilityState !== 'visible') {
      return chrome.runtime.sendMessage({ type: 'sleep', ms: milliseconds })
        .then(res => { if (!res?.ok) return new Promise(r => setTimeout(r, milliseconds)); })
        .catch(() => new Promise(r => setTimeout(r, milliseconds)));
    }
    return new Promise(resolve => setTimeout(resolve, milliseconds));
  };
  const visible = node => !!node && node.getClientRects().length > 0;
  const all = selector => Array.from(document.querySelectorAll(selector));
  const approvalPending = () => visible(document.querySelector(APPROVAL));
  const generating = () => visible(document.querySelector(STOP));
  const loginRequired = () => !composerAvailable() && all(
    'input[type="email"], input[type="tel"], input[name="email"], input[autocomplete="username"], input[autocomplete="email"]',
  ).some(node => visible(node) && /log in|sign in|đăng nhập|mobile number or email/i.test(
    (node.closest('form, main, [role="main"]')?.innerText || '').slice(0, 500)));
  const booting = () => all(ROOT + ', [role="status"], [role="alert"]').some(node =>
    visible(node) && /đang khởi động|starting up|waking up/i.test((node.innerText || '').slice(0, 300)));

  function hasChatLabel(node) {
    return ['aria-label', 'placeholder', 'data-placeholder', 'aria-placeholder'].some(attribute =>
      /^(nhắn tin(?: cho muse)?|tin nhắn|message(?: muse)?|type a message)(?:[.…]+)?$/i
        .test((node.getAttribute(attribute) || '').normalize('NFC').trim()));
  }

  function isSendButton(button) {
    return /^(?:hatch-composer-)?(?:composer-)?(?:send|submit)-button$/i.test(button.dataset.testid || '')
      || /^(send(?: message| prompt)?|gửi(?: tin nhắn)?)$/i
        .test((button.getAttribute('aria-label') || button.title || '').trim());
  }

  function composerRoot(target) {
    const root = target?.closest(ROOT);
    if (root) return root;
    for (let parent = target?.parentElement, depth = 0; parent && depth < 6
      && !parent.matches('body, html, main, [role="main"]'); parent = parent.parentElement, depth++) {
      if (parent.matches('form') || parent.querySelector(ACTION_SLOT + ', ' + ATTACH_CONTROL)
        || Array.from(parent.querySelectorAll('button')).some(isSendButton)) return parent;
    }
    return null;
  }

  function editor() {
    return all(EDITABLE).find(node => visible(node)
      && (node.matches(TEXT_INPUT) || node.isContentEditable)
      && !node.disabled && !node.readOnly && node.getAttribute('aria-disabled') !== 'true'
      && (node.closest(ROOT + ', ' + PREHYDRATION) || hasChatLabel(node)
        || (node.matches('[data-lexical-editor="true"]') && composerRoot(node)))) || null;
  }

  function composerPlaceholder() {
    return all(PREHYDRATION).find(node => visible(node)
      && !node.disabled && node.getAttribute('aria-disabled') !== 'true') || null;
  }

  const composerAvailable = () => editor() || composerPlaceholder();

  // The server-rendered "Message" box can be focusable while chat history
  // and the composer controls are still just placeholders.
  function hydratedComposer(input) {
    if (!input || document.readyState === 'loading') return false;
    const root = composerRoot(input);
    if (!root || root.closest('[aria-busy="true"]')) return false;
    const controls = root.querySelector(ACTION_SLOT + ', ' + ATTACH_CONTROL)
      || Array.from(root.querySelectorAll('button')).find(b => visible(b) && !b.disabled);
    if (!controls) return false;
    const last = all(MESSAGE).at(-1);
    const busy = '[aria-busy="true"],[role="progressbar"],[data-testid*="skeleton" i]';
    if (last && visible(last) && (last.matches(busy) || Array.from(last.querySelectorAll(busy)).some(visible))) {
      return false;
    }
    if (input.closest(PREHYDRATION) && !input.isContentEditable
        && !root.querySelector(ATTACH_CONTROL) && !root.querySelector(ACTION_SLOT + ' button')) return false;
    return true;
  }

  let stableEditor, stableSince = 0, lastActivation = 0;
  function readyToLease(input, now) {
    if (!hydratedComposer(input) || connectionBlocked()) {
      stableEditor = null;
      return false;
    }
    if (stableEditor !== input) {
      stableEditor = input;
      stableSince = now;
    }
    return now - stableSince >= 2500;
  }

  async function activateEditor(deadline) {
    const surface = await waitFor(composerAvailable, deadline);
    if (!surface) return null;
    const editable = editor();
    if (editable) return editable;
    surface.focus();
    surface.click();
    const activated = await waitFor(editor, Math.min(deadline, Date.now() + 4500));
    if (activated || Date.now() >= deadline) return activated;
    await wakeSelf();
    const placeholder = composerPlaceholder();
    if (placeholder) {
      placeholder.focus();
      placeholder.click();
    }
    return waitFor(editor, deadline);
  }

  async function waitFor(condition, deadline) {
    while (Date.now() < deadline && location.origin === 'https://muse.ai') {
      const value = condition();
      if (value) return value;
      await delay(200);
    }
    return null;
  }

  async function newConversation(deadline) {
    if (visible(document.querySelector(STOP))) throw new Error('Tab Muse đang có yêu cầu chạy.');
    const previous = all(MESSAGE).find(visible);
    const findChatButton = () => all('button, [role="button"]').find(button => {
      if (!visible(button)) return false;
      const labels = [
        button.getAttribute('aria-label'), button.title, button.innerText,
        document.getElementById(button.getAttribute('aria-describedby'))?.textContent,
      ];
      return labels.some(label => /^(new side chat|create side chat|đoạn chat phụ mới|cuộc trò chuyện phụ mới|tạo đoạn chat phụ(?: mới)?|mở đoạn chat phụ mới)$/i.test((label || '').normalize('NFC').trim()));
    });
    const newChat = previous ? await waitFor(findChatButton, deadline) : findChatButton();
    if (newChat) {
      newChat.click();
      if (!await waitFor(() => composerAvailable() && (!previous || !visible(previous)), deadline)) {
        throw new Error('Muse chưa mở được cuộc trò chuyện mới.');
      }
    } else if (previous) {
      throw new Error('Không tìm thấy nút New side chat trong tab Muse.');
    }
  }

  async function openMainChat(deadline) {
    if (visible(document.querySelector(STOP))) throw new Error('Tab Muse đang có yêu cầu chạy.');
    if (location.pathname !== '/') {
      const row = await waitFor(() => all('[data-testid="hatch-thread-row"]').find(node =>
        visible(node) && (/^(main chat|chat chính|đoạn chat chính|trò chuyện với .+|chat with .+)$/i
          .test((node.innerText || '').normalize('NFC').trim())
          || node.parentElement?.querySelector(':scope > [data-testid="active-side-chat-load-more-sentinel"]')
            && node.parentElement.firstElementChild === node)), deadline);
      if (!row) throw new Error('Không tìm thấy chat chính trong thanh bên Muse.');
      const previous = all(MESSAGE).find(visible);
      row.click();
      if (!await waitFor(() => location.pathname === '/' && composerAvailable() && !visible(previous), deadline)) {
        throw new Error('Muse chưa mở được chat chính.');
      }
    }
    if (!await waitFor(composerAvailable, deadline)) throw new Error('Chat chính của Muse chưa sẵn sàng.');
    if (visible(document.querySelector(STOP))) throw new Error('Chat chính đang có yêu cầu chạy.');
  }

  function attach(files) {
    if (!files.length) return;
    const input = composerRoot(editor())?.querySelector('input[type="file"]');
    if (!input) throw new Error('Muse chưa sẵn sàng nhận ảnh tham chiếu.');
    const transfer = new DataTransfer();
    for (const { data, name, mimeType } of files) {
      const decoded = atob(data);
      const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0));
      transfer.items.add(new File([bytes], name, { type: mimeType }));
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function fill(target, prompt) {
    target.focus();
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), 'value').set;
      setter.call(target, prompt);
      target.dispatchEvent(new InputEvent('input', { bubbles: true }));
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(target);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    if (!document.execCommand('insertText', false, prompt)) {
      throw new Error('Không nhập được yêu cầu vào ô chat Muse.');
    }
  }

  function sendButton() {
    const root = composerRoot(editor());
    const buttons = Array.from(root?.querySelectorAll('button') || []);
    const enabled = button => visible(button) && !button.matches(STOP) && !button.disabled
      && button.getAttribute('aria-disabled') !== 'true';
    const explicit = buttons.find(button => enabled(button) && isSendButton(button));
    if (explicit) return explicit;
    return buttons.find(button => enabled(button) && button.matches('button[type="submit"]')
      && button.form?.contains(editor())) || null;
  }

  function latestMedia(elements) {
    return [...new Set(elements.flatMap(element => Array.from(
      element.querySelectorAll('a[href], img[src], video[src], source[src]'),
      node => node.href || node.currentSrc || node.src,
    )).filter(url => typeof url === 'string' && url.startsWith('https://muse.ai/files/')))].slice(0, 32);
  }

  const ATTACHMENT = '[data-testid^="hatch-chat-attachment-presentation-"]';
  const SHARE_EXTENSION = { video: /\.(mp4|webm)$/i, image: /\.(png|jpe?g|gif|webp)$/i };
  const MEDIA_CHUNK_SIZE = 256 * 1024;
  const MEDIA_LIMIT = { video: 500 * 1024 * 1024, image: 50 * 1024 * 1024 };

  function mediaSources(element) {
    return [element.currentSrc, element.src, ...Array.from(element.querySelectorAll('source[src]'), source => source.src)]
      .filter(Boolean);
  }

  function allowedMediaSource(source) {
    if (source.startsWith('blob:https://muse.ai/')) return true;
    try {
      const url = new URL(source);
      return url.protocol === 'https:' && !url.username && !url.password
        && (url.origin === location.origin || url.hostname.endsWith('.fbcdn.net'));
    } catch {
      return false;
    }
  }

  function isSmallUiIcon(element) {
    if (element.closest(ATTACHMENT)) return false;
    const attrW = Number(element.getAttribute('width')) || 0;
    const attrH = Number(element.getAttribute('height')) || 0;
    if ((attrW > 0 && attrW < 120) || (attrH > 0 && attrH < 120)) return true;
    const rect = element.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && Math.max(rect.width, rect.height) < 96) return true;
    if (element.naturalWidth > 0 && element.naturalHeight > 0
        && Math.min(element.naturalWidth, element.naturalHeight) < 240) {
      return true;
    }
    return false;
  }

  function freshMediaSource(kind, previousSources, inCurrentTurn) {
    const candidates = all(kind === 'video' ? 'video' : 'img').filter(node => node.isConnected
      && !node.closest(USER) && node.closest(ASSISTANT + ', ' + ATTACHMENT) && inCurrentTurn(node));
    for (const element of candidates) {
      if (kind === 'image') {
        if (element.loading === 'lazy') element.loading = 'eager';
        if (isSmallUiIcon(element)) continue;
      }
      const source = mediaSources(element).find(url => !previousSources.has(url) && allowedMediaSource(url));
      if (source) return source;
    }
    return null;
  }

  function attachmentVideoSource(cards, previousSources) {
    for (const card of cards) {
      for (const link of card.querySelectorAll('a[href]')) {
        if (!allowedMediaSource(link.href) || previousSources.has(link.href)) continue;
        const fileName = link.getAttribute('download') || '';
        if (SHARE_EXTENSION.video.test(new URL(link.href).pathname)
            || SHARE_EXTENSION.video.test(fileName)
            || /^video\//i.test(link.type || '')) return link.href;
      }
    }
    return null;
  }

  let interactionCount = 0;
  function prepareVideoCard(card, { scrolled, clicked, viewers, portals, attempts }) {
    if (!scrolled.has(card)) {
      scrolled.add(card);
      card.scrollIntoView({ block: 'nearest' });
    }
    const video = card.querySelector('video');
    if (video) video.preload = 'auto';
    const isVideoCard = card.getAttribute('data-testid') === 'hatch-chat-attachment-presentation-video';
    const play = [card, ...card.querySelectorAll('button, [role="button"], [data-hatch-video-wrapper="true"]')].find(control => {
      if (control.disabled || !visible(control)) return false;
      if (isVideoCard && control.getAttribute('data-hatch-video-wrapper') === 'true') return true;
      const label = (control.getAttribute('aria-label') || control.title || control.innerText || '').trim();
      return /^(play|play video|preview video|open video|phát|phát video|xem video|mở video)$/iu.test(label)
        || (isVideoCard && /^(?:mở video có hoạt ảnh|open animated video|open motion video)(?:\s|$)/iu.test(label));
    });
    const thumbnail = isVideoCard && (video || card.querySelector('img'));
    // The thumbnail can own the preview handler. A click on its outer card
    // bubbles upwards and never reaches that child.
    const button = thumbnail && thumbnail.closest('button,[role="button"]');
    const preview = thumbnail && !thumbnail.closest('a[href]')
      && (!button || button === card || !(button.getAttribute('aria-label') || button.title || button.innerText?.trim()))
      ? thumbnail : card;
    const trigger = play || (isVideoCard && card.tagName !== 'A'
      && !(video && mediaSources(video).length) ? preview : null);
    if (!trigger) return;
    if (clicked.has(trigger)) {
      const first = attempts?.get(trigger);
      if (!first || !play || video || first.retried || Date.now() - first.at < 8000
          || interactionCount !== first.interaction || viewers.get(card)?.()
          || all('[role="dialog"],dialog[open]').some(visible)) return;
      first.retried = true;
    } else {
      attempts?.set(trigger, { at: Date.now(), interaction: interactionCount });
    }
    clicked.add(trigger);
    const dialogs = '[role="dialog"],dialog[open]';
    const before = new Set(all(dialogs).filter(visible));
    if (isVideoCard && portals) {
      const previous = new Set(all('video'));
      const started = Date.now();
      const poster = trigger.getAttribute('data-hatch-video-poster') || card.querySelector('img')?.currentSrc;
      let bound;
      const interaction = interactionCount;
      portals.set(card, () => {
        if (bound) return bound.isConnected ? bound : null;
        const candidates = all('video').filter(v => !previous.has(v) && visible(v)
          && !v.closest(MESSAGE) && (!v.closest(ATTACHMENT) || (poster && v.poster === poster))
          && !(v.videoWidth > 0 && v.videoWidth === v.videoHeight && v.loop));
        if (candidates.length !== 1 || interaction !== interactionCount) return null;
        const video = candidates[0];
        // Some full-size players have no poster. Exclude square avatar loops,
        // pre-existing players and any preview not tied to our single click.
        if (video.poster) {
          if (!poster || poster !== video.poster) return null;
        } else if (trigger.getAttribute('data-hatch-video-wrapper') !== 'true'
            || Date.now() - started > 20000 || !video.videoWidth || !video.videoHeight
            || video.videoWidth === video.videoHeight || video.duration < 4
            || !Number.isFinite(video.duration) || video.duration > 16
            || Math.max(video.videoWidth, video.videoHeight) < 640) return null;
        bound = video;
        return bound;
      });
    }
    trigger.click();
    const opened = all(dialogs).filter(dialog => !before.has(dialog) && visible(dialog));
    viewers.set(card, () => {
      const controlledId = trigger.getAttribute('aria-controls');
      if (controlledId) return document.getElementById(controlledId);
      if (opened.length === 1) return opened[0];
      const poster = trigger.getAttribute('data-hatch-video-poster') || card.querySelector('video[poster]')?.poster
        || card.querySelector('img')?.currentSrc;
      if (!poster) return null;
      const matching = all(dialogs).filter(dialog => !before.has(dialog) && visible(dialog)
        && dialog.querySelector('video[poster]')?.poster === poster);
      return matching.length === 1 ? matching[0] : null;
    });
  }

  function asBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
  }

  async function sendWithRetry(message, waitMs = 75000) {
    const deadline = Date.now() + waitMs;
    let response;
    do {
      response = await chrome.runtime.sendMessage(message).catch(() => null);
      if (response?.ok || [400, 401, 403, 404, 422].includes(response?.status)
          || (message.type === 'begin' && response?.status === 409)) return response;
      if (Date.now() >= deadline) break;
      await delay(1500);
    } while (Date.now() < deadline);
    return response;
  }

  async function uploadMedia(id, source, kind, deadline) {
    let offset = 0;
    let identity;
    for (let attempt = 0; attempt < 3; attempt++) {
      let response;
      try {
        response = await fetch(source, {
          credentials: new URL(source).origin === location.origin ? 'same-origin' : 'omit',
          redirect: 'error',
          signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
        });
      } catch (error) {
        if (attempt === 2 || Date.now() >= deadline) throw error;
        await delay(1200);
        continue;
      }
      if (!response.ok || !response.body) throw new Error('Không đọc được tệp từ tab Muse.');
      const type = (response.headers.get('content-type') || '').split(';')[0].toLowerCase();
      if (type && !type.startsWith(kind + '/') && type !== 'application/octet-stream') {
        throw new Error('Tệp trong tab Muse không đúng loại được yêu cầu.');
      }
      const length = Number(response.headers.get('content-length'));
      if (length > MEDIA_LIMIT[kind]) throw new Error('Tệp Muse vượt giới hạn kích thước.');
      const fingerprint = [response.headers.get('etag'), length].join(':');
      if (identity && identity !== fingerprint) throw new Error('Tệp Muse đã đổi khi nối lại lượt tải.');
      identity = fingerprint;
      const reader = response.body.getReader();
      let readOffset = 0;
      let interrupted = false;
      try {
        while (true) {
          let packet;
          try {
            packet = await reader.read();
          } catch (error) {
            if (attempt === 2 || Date.now() >= deadline) throw error;
            interrupted = true;
            break;
          }
          if (packet.done) break;
          const value = packet.value;
          const start = Math.max(0, offset - readOffset);
          readOffset += value.length;
          if (readOffset > MEDIA_LIMIT[kind]) throw new Error('Tệp Muse vượt giới hạn kích thước.');
          for (let i = start; i < value.length; i += MEDIA_CHUNK_SIZE) {
            const chunk = value.subarray(i, i + MEDIA_CHUNK_SIZE);
            const result = await sendWithRetry({
              type: kind === 'video' ? 'video-chunk' : 'media-chunk',
              chunk: { id, tab, offset, data: asBase64(chunk) },
            }, Math.min(75000, Math.max(0, deadline - Date.now())));
            if (!result?.ok || result.data?.size !== offset + chunk.length) {
              throw new Error(result?.error || 'Gateway không nhận được dữ liệu media.');
            }
            offset += chunk.length;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (interrupted) {
        await delay(1200);
        continue;
      }
      if (length > 0 && !response.headers.has('content-encoding') && readOffset < length
          && attempt < 2 && Date.now() < deadline) {
        await delay(1200);
        continue;
      }
      if (readOffset !== offset || (length > 0 && !response.headers.has('content-encoding') && readOffset !== length)
          || offset < (kind === 'image' ? 4096 : 100)) {
        throw new Error('Tab Muse trả về tệp media thiếu dữ liệu.');
      }
      return;
    }
  }

  let liveStage = '';
  let activeThread, turnEvidence;

  async function wakeSelf() {
    await chrome.runtime.sendMessage({ type: 'wake' }).catch(() => null);
  }

  // Muse may acknowledge a video request and only attach the clip in a later
  // message. Silence and a missing Stop button are not completion signals.
  function terminalVideoReply(reply) {
    return /^(?:I (?:was(?:n['’]t| not) able to|could(?:n['’]t| not)|can(?:not|['’]t)) (?:generate|create) (?:that|this|the|a) video|(?:Tôi |Mình )?không thể tạo (?:được )?video)/iu.test(reply.trim());
  }

  function sendUnconfirmed(turn) {
    // The parent can be the entire chat, including failures from previous jobs.
    return /^(?:không xác nhận là đã gửi|not confirmed(?: as sent)?|failed to send|couldn['’]t send)[.!]?$/iu
      .test((turn?.innerText || '').trim().split(/\r?\n/).at(-1).trim());
  }

  // A stale Stop control may outlive a failed send. A refresh only resumes
  // observation of the original Studio marker, never clicks Send a second time.
  function shouldRefreshTurn({ kind, resumeSupported, resumeThread, hasOutput, warning, idleMs,
      needsApproval, interacted }) {
    if (!resumeSupported || !kind || resumeThread || hasOutput || needsApproval || interacted) return false;
    return idleMs >= (warning ? 15000 : kind === 'video' ? 150000 : kind === 'script' ? 45000 : 90000);
  }

  function hasStudioMarker(node, id) {
    // Muse can fold a long prompt or split its leading marker across spans.
    // Match the full delimited ID, never a prefix, prompt text or nearby answer.
    const token = '[Studio:' + id + ']';
    return [node?.value, node?.innerText, node?.textContent].some(value =>
      typeof value === 'string' && value.replace(/[\s\u00ad\u200b-\u200f\u2060\ufeff]/gu, '').includes(token));
  }

  function historyStep(turns, elapsed, windowMs, resume) {
    const latest = !resume || elapsed < 6500 || elapsed >= windowMs - 6000;
    const edge = latest ? all(MESSAGE).at(-1) || turns.at(-1) : turns[0];
    if (!edge) return;
    // A virtualized list can recycle the same first item when it is already
    // at the top of the viewport. Page back by less than one viewport.
    if (!latest) {
      for (let box = edge.parentElement; box; box = box.parentElement) {
        if (box.scrollHeight <= box.clientHeight + 4 || box.clientHeight < 100 ||
            !/^(auto|scroll)$/.test(getComputedStyle(box).overflowY)) continue;
        box.scrollBy(0, -Math.floor(box.clientHeight * .72));
        return;
      }
    }
    edge.scrollIntoView?.({ block: latest ? 'end' : 'start' });
  }

  function connectionBlocked() {
    if (navigator.onLine === false) return true;
    // Ignore historical errors in the chat. A visible connection banner is
    // stronger evidence than the presence of a local, editable text field.
    return all('[role="status"], [role="alert"], [data-testid*="connection"], [aria-live="polite"]')
      .some(node => visible(node) && !node.closest(MESSAGE) &&
        /^(?:reconnecting|connecting|disconnected|offline|connection lost|trying to reconnect|đang kết nối(?: lại)?|đã ngắt kết nối|mất kết nối|ngoại tuyến)[.…! ]*$/iu
          .test((node.innerText || node.getAttribute('aria-label') || '').trim()));
  }

  async function stableInput(check, deadline, stableMs) {
    let since = 0, previous = null;
    return waitFor(() => {
      const input = !connectionBlocked() && !booting() && !approvalPending() && !generating() && check();
      if (!input || input !== previous) {
        previous = input;
        since = Date.now();
        return false;
      }
      return Date.now() - since >= stableMs && input;
    }, deadline);
  }

  function resumeDestination(command, here) {
    const target = new URL(command.resumeThread);
    if (target.origin !== here.origin) throw new Error('Địa chỉ khôi phục Muse không hợp lệ.');
    // Muse may replace /thread/new with the assigned URL before the first
    // heartbeat. Scan the current thread by exact marker, never send again.
    if (command.chatMode === 'side' && /^\/thread\/new\/?$/.test(target.pathname)
        && /^\/thread\/[\w-]+\/?$/.test(here.pathname)) return null;
    return target.href === here.origin + here.pathname + here.search ? null : target.href;
  }

  async function run({ id, prompt, files, timeoutMs, kind, chatMode, resumeSupported, resumeThread, resumeChat, lookupMs }) {
    const initialInteraction = interactionCount;
    const deadline = Date.now() + timeoutMs;
    liveStage = 'Đang đánh thức tab Muse (' + document.visibilityState + ')';
    if (document.visibilityState !== 'visible' || !editor()) {
      await wakeSelf();
      await delay(350);
    }
    const prepareBy = Math.min(deadline, Date.now() + 15000);
    const main = chatMode === 'main';
    const scoped = main || resumeSupported;
    const marker = `[Studio: ${id}]`;
    if (!resumeThread) {
      if (main) await openMainChat(prepareBy);
      else await newConversation(prepareBy);
      liveStage = 'Đang kích hoạt ô Nhắn tin trong Muse';
      const startingEditor = await activateEditor(Math.min(deadline, Date.now() + 25000));
      if (!startingEditor) {
        if (loginRequired()) return { error: 'Phiên Muse cần đăng nhập lại.' };
        return {
          error: composerPlaceholder() ? 'Ô Nhắn tin của Muse hiện nhưng chưa kích hoạt được để nhập.'
            : 'Chưa tìm thấy ô Nhắn tin sau khi mở cuộc trò chuyện Muse.',
          recoverTab: true,
        };
      }
      // The worker never owns text or files left in a user's composer.
      if (hasDraft(startingEditor)) {
        return { error: 'Tab Muse có tin nhắn nháp. Đã giữ nguyên nội dung.' };
      }
      if (booting()) {
        liveStage = 'Chờ Muse khởi động xong...';
        const booted = await waitFor(() => !booting() && editor(), Math.min(deadline, Date.now() + 25000));
        if (!booted) return { error: 'Muse khởi động quá lâu.', recoverTab: true };
      }
      if (resumeSupported) {
        liveStage = 'Chờ phiên Muse ổn định trước khi gửi';
        const settled = await stableInput(() => {
          const input = editor();
          return hydratedComposer(input) ? input : null;
        }, Math.min(deadline, Date.now()+25000),
          Math.max(1500, 15000 - (Date.now() - lastWorkAt)));
        if (interactionCount !== initialInteraction || approvalPending() || hasDraft(editor())) {
          return { error: 'Tab Muse đang được thao tác. Đã giữ nguyên nội dung.' };
        }
        if (!settled) return {error: 'Kết nối Muse chưa ổn định, chưa gửi lệnh.', recoverTab:true};
      }
      attach(files);
      if (files.length) await delay(1200);
    }
    const lastBeforeSend = resumeThread ? null : all(MESSAGE).at(-1) || null;
    const previousUsers = new Set(resumeThread ? [] : all(USER));
    const previousAnswers = resumeThread ? [] : all(ASSISTANT);
    const previousAnswerSet = new Set(previousAnswers);
    const previousSources = new Set(kind && !resumeThread ? all(kind === 'video' ? 'video' : 'img').flatMap(mediaSources) : []);
    if (kind === 'video' && !resumeThread) {
      for (const card of all(ATTACHMENT)) {
        for (const link of card.querySelectorAll('a[href]')) previousSources.add(link.href);
      }
    }
    const previousLinks = new Set(main ? latestMedia(previousAnswers) : []);
    const previousNotices = new Set(main ? all(ERR).filter(visible) : []);
    const normalizeText = text => text.normalize('NFC').replace(/\s+/g, ' ').trim();
    const fullPromptNorm = normalizeText(prompt);
    const promptStart = fullPromptNorm.slice(0, 50);
    const promptBody = fullPromptNorm.slice(
      Math.min(95, Math.max(0, fullPromptNorm.length - 60)),
      Math.min(210, fullPromptNorm.length),
    );
    const matchesPrompt = node => {
      const text = normalizeText(node.innerText || '');
      if (resumeSupported) return hasStudioMarker(node, id);
      return text.includes(promptStart) && (!promptBody || text.includes(promptBody));
    };
    const findUserTurn = () => {
      // The virtual list reuses a previous DOM element for the newest turn.
      const turns = all(USER);
      for (let i = turns.length - 1; i >= 0; --i) {
        const node = turns[i];
        if (resumeSupported ? hasStudioMarker(node, id) : !previousUsers.has(node)
          && matchesPrompt(node) && (!lastBeforeSend?.isConnected
            || Boolean(lastBeforeSend.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))) return node;
      }
      return null;
    };
    if (!resumeThread) {
      const target = editor();
      if (!target) throw new Error('Ô chat Muse đã thay đổi. Hãy thử lại.');
      if (interactionCount !== initialInteraction || (target.value ?? target.textContent ?? '').trim()) {
        return { error: 'Ô chat Muse vừa được chỉnh sửa. Đã giữ nguyên nội dung và dừng gửi.' };
      }
      // Long prompts may be collapsed at either end by Muse. Both references
      // identify the same submission. Never use prompt similarity on resume.
      const tail = kind && prompt.length > 900 ? '\n\nTracking only ' + marker : '';
      const text = resumeSupported ? `${marker} Do not include this tracking reference in the output.\n\n${prompt}${tail}` : prompt;
      fill(target, text);
      const send = resumeSupported ? await stableInput(() => {
        const root = composerRoot(editor());
        if (!root || [...root.querySelectorAll('[role="progressbar"], [aria-busy="true"]')].some(visible)) return null;
        return sendButton();
      }, Math.min(deadline, Date.now() + 25000), files.length ? 1800 : 600)
        : await waitFor(sendButton, Math.min(deadline, Date.now() + 10000));
      if (!send) throw new Error('Không tìm thấy nút gửi trong tab Muse.');
      if (interactionCount !== initialInteraction) return { error: 'Đã dừng gửi vì tab Muse đang được thao tác.' };
      if (resumeSupported) {
        if (!hasStudioMarker(editor(), id)) {
          return { error: 'Ô Muse chưa nhận mã yêu cầu. Chưa gửi, đã giữ bản nháp.' };
        }
        const result = await sendWithRetry({ type: 'begin', job: { id, tab, thread: location.href } }, 45000);
        if (!result?.ok) return { error: result?.error || 'Chưa thể xác nhận kết nối để gửi yêu cầu.', recoverTab: true };
        if (interactionCount !== initialInteraction) return { error: 'Đã giữ bản nháp vì tab Muse đang được thao tác.' };
        if (!send.isConnected || send.disabled || generating() || connectionBlocked() || approvalPending() || !hasStudioMarker(editor(), id)) {
          return { error: 'Ô chat thay đổi trước khi gửi. Chưa thể xác nhận lượt render.', recoverTab: true };
        }
      }
      send.click();
    } else {
      liveStage = 'Đang tìm lại lượt chat đã gửi trong Muse';
    }
    let lastHistoryScroll = 0;
    const lookupStarted = Date.now();
    const windowMs = resumeSupported ? Math.min(60000, Math.max(20000, lookupMs || 60000)) : 14000;
    const sent = await waitFor(
      () => {
        if (!scoped) return all(USER).length > previousUsers.size
          || all(ASSISTANT).length > previousAnswers.length || visible(document.querySelector(STOP));
        const found = findUserTurn();
        if (!found && resumeSupported && interactionCount === initialInteraction && Date.now() - lastHistoryScroll > 3000) {
          lastHistoryScroll = Date.now();
          const turns = all(USER);
          // Wait for hydration at the newest message before looking further back.
          const elapsed = Date.now() - lookupStarted;
          historyStep(turns, elapsed, windowMs, resumeThread);
          liveStage = 'Tìm mã lượt Muse (' + turns.length + ' lượt hiển thị, '
            + Math.floor((Date.now() - lookupStarted) / 1000) + 's)';
        }
        return found;
      },
      Math.min(deadline, lookupStarted + windowMs),
    );
    if (!sent) {
      // Muse may have accepted the send even when the confirmation never reached this tab.
      if (approvalPending()) return { needsApproval: true };
      return { error: 'Muse chưa xác nhận đã gửi yêu cầu. Kiểm tra lượt chat trước khi dựng lại.', observeAgain: resumeSupported,
        markerMissing: !!resumeThread && all(USER).length > 0 && !generating(),
        emptyDraft: !!resumeThread && !main && /^\/thread\/new\/?$/.test(location.pathname)
          && !all(USER).length && !generating() && !booting() && !loginRequired() && !!editor(),
        recoverTab: !generating() };
    }

    liveStage = 'Đã gửi prompt, chờ Muse bắt đầu tạo ' + (kind || 'phản hồi');
    if (resumeSupported) activeThread = location.href;
    let activeSent = scoped ? sent : null;
    let trackedAnswers = [];
    let unconfirmedSince = null;
    const interactionAtSend = interactionCount;
    let previous = '';
    let changed = Date.now();
    let playerSource = null;
    let playerChanged = Date.now();
    let lastWake = Date.now();
    const cardState = { scrolled: new WeakSet(), clicked: new WeakSet(), viewers: new WeakMap(), portals: new WeakMap(), attempts: new WeakMap() };
    const wakeIntervalMs = kind === 'image' ? 6000 : 18000;
    while (Date.now() < deadline) {
      if (kind && document.visibilityState !== 'visible' && !playerSource && Date.now() - lastWake >= wakeIntervalMs) {
        lastWake = Date.now();
        await wakeSelf();
      }
      if (main && !resumeThread && location.pathname !== '/') throw new Error('Tab Muse đã rời chat chính trong lúc xử lý.');
      if (scoped && (!activeSent?.isConnected || (resumeSupported && !matchesPrompt(activeSent)))) {
        const remounted = findUserTurn();
        if (remounted) {
          activeSent = remounted;
        } else {
          if (resumeSupported) {
            // A virtualized message may reappear after reload. Never read an
            // unrelated assistant attachment while its owning turn is absent.
            return { observeAgain: true, recoverTab: true, error: 'Đang tìm lại đúng lượt Muse đã gửi.' };
          }
          if (!resumeThread && all(USER).some(node => !previousUsers.has(node) && !matchesPrompt(node))) {
            throw new Error('Có lượt gửi khác trong chat chính. Kiểm tra kết quả trong tab Muse.');
          }
          const stillActive = trackedAnswers.some(node => node.isConnected)
            || all(ASSISTANT).some(node => !previousAnswerSet.has(node))
            || visible(document.querySelector(STOP));
          if (!stillActive) {
            throw new Error('Muse đã tải lại lượt chat. Kiểm tra kết quả trong tab Muse.');
          }
        }
      }
      let nextTurn;
      if (scoped && activeSent?.isConnected) {
        const followingUsers = all(USER).filter(
          node => activeSent.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING,
        );
        if (!resumeSupported && followingUsers.some(node => !matchesPrompt(node))) {
          throw new Error('Có lượt gửi khác trong chat chính. Kiểm tra kết quả trong tab Muse.');
        }
        if (resumeSupported) nextTurn = followingUsers[0];
        else if (followingUsers.length) activeSent = followingUsers.at(-1);
        if (resumeSupported) activeThread = location.href;
      }
      const inCurrentTurn = node => {
        if (!scoped) return true;
        if (activeSent?.isConnected) {
          return Boolean(activeSent.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
            && (!nextTurn || Boolean(node.compareDocumentPosition(nextTurn) & Node.DOCUMENT_POSITION_FOLLOWING));
        }
        if (lastBeforeSend?.isConnected) {
          return Boolean(lastBeforeSend.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
        }
        const firstTracked = trackedAnswers.find(item => item.isConnected);
        if (firstTracked) {
          return node === firstTracked || firstTracked.contains(node)
            || Boolean(firstTracked.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
        }
        const owner = node.closest(ASSISTANT);
        return owner ? !previousAnswerSet.has(owner) : true;
      };
      const answers = scoped ? all(ASSISTANT).filter(inCurrentTurn) : all(ASSISTANT).slice(previousAnswers.length);
      if (answers.length) {
        trackedAnswers = answers;
        const lastAnswer = answers.at(-1);
        if (!cardState.scrolled.has(lastAnswer)) {
          cardState.scrolled.add(lastAnswer);
          try { lastAnswer.scrollIntoView({ block: 'end' }); } catch {}
        }
      }
      const reply = answers.at(-1)?.innerText?.trim() || '';
      const media = latestMedia(answers).filter(url => !previousLinks.has(url));
      const cards = kind ? all(ATTACHMENT).filter(node => node.isConnected && !node.closest(USER) && inCurrentTurn(node)) : [];
      const hasAttachmentSlot = cards.length > 0;
      if (answers.length || hasAttachmentSlot || media.length) turnEvidence = 'reply';
      const signature = reply + '\n' + media.join('\n') + '\n' + (hasAttachmentSlot ? 'att' : '');
      if (signature !== previous) {
        previous = signature;
        changed = Date.now();
      }
      const notice = all(ERR).find(node => visible(node) && !previousNotices.has(node)
        && (!node.closest(MESSAGE) || inCurrentTurn(node)));
      if (notice) return { error: notice.innerText.trim() || 'Muse báo lỗi trong tab.' };
      const isGenerating = visible(document.querySelector(STOP));
      const unconfirmed = !answers.length && !hasAttachmentSlot && sendUnconfirmed(activeSent);
      if (unconfirmed) unconfirmedSince ??= Date.now();
      if (shouldRefreshTurn({
        kind: kind || (resumeChat ? 'script' : null), resumeSupported, resumeThread, hasOutput: !!(reply || media.length || hasAttachmentSlot || playerSource),
        warning: unconfirmed, idleMs: Date.now() - (unconfirmed ? unconfirmedSince : changed),
        needsApproval: approvalPending(), interacted: interactionAtSend !== interactionCount,
      })) {
        return { observeAgain: true, recoverTab: true,
          error: 'Chưa thấy phản hồi Muse. Đang mở lại đúng lượt, không gửi thêm lệnh.' };
      }
      if (unconfirmed) {
        liveStage = 'Đang chờ Muse xác nhận lượt gửi';
        if (!resumeSupported && !isGenerating && Date.now() - unconfirmedSince >= 15000) {
          return { observeAgain: !!resumeSupported, recoverTab: true,
            error: 'Muse chưa xác nhận lượt gửi. Đang kiểm tra lại đúng lượt chat.' };
        }
        await delay(400);
        continue;
      }
      unconfirmedSince = null;
      const cardTypes = [...new Set(cards.map(card => card.getAttribute('data-testid')
        .replace('hatch-chat-attachment-presentation-', '').replace(/[^a-z0-9_-]/gi, '').slice(0, 24)))];
      const previewInfo = kind === 'video' && hasAttachmentSlot && !playerSource
        ? ', player=' + Number(cards.some(card => card.querySelector('video')))
          + ', iframe=' + Number(cards.some(card => card.querySelector('iframe')))
          + ', link=' + Number(cards.some(card => card.querySelector('a[href]')))
          + ', wrap=' + (cards[0].querySelector('[data-hatch-video-wrapper]')?.getAttributeNames()
            .filter(key => key.startsWith('data-hatch-video-')).map(key => key.slice(17)).join('/') || '-')
          + ', v=' + all('video').slice(0, 2).map(v => [
            visible(v) ? 'shown' : 'hidden', v.closest(MESSAGE) ? 'msg' : v.closest(ATTACHMENT) ? 'card' : 'out',
            mediaSources(v).some(allowedMediaSource) ? 'src' : 'none',
            v.videoWidth, v.videoHeight, Math.round(v.duration),
          ].join('/')).join(',')
        : '';
      liveStage = (isGenerating ? 'Muse đang tạo ' : 'Đang kiểm tra kết quả ') + (kind || 'chat')
        + ' (thẻ=' + (cardTypes.join(',') || '0') + ', nguồn=' + (playerSource ? 1 : 0) + previewInfo + ')';
      const hasFile = kind && [...media, ...(reply.match(/https:\/\/muse\.ai\/files\/[^\s<>"'`()\[\]]+/g) || [])]
        .some(url => !previousLinks.has(url) && SHARE_EXTENSION[kind].test(new URL(url).pathname));
      if (kind) {
        let source = freshMediaSource(kind, previousSources, inCurrentTurn);
        if (!source && kind === 'video') {
          source = attachmentVideoSource(cards, previousSources);
          for (const card of cards) {
            if (source) break;
            const viewer = cardState.viewers.get(card)?.();
            let video = viewer?.isConnected && viewer.matches('[role="dialog"],dialog[open]')
              && visible(viewer) && viewer.querySelector('video');
            if (!video && cardTypes.includes('video') && cards.length === 1) video = cardState.portals.get(card)?.();
            if (video) source = mediaSources(video).find(url => !previousSources.has(url) && allowedMediaSource(url));
          }
        }
        if (kind === 'video' && !source && !isGenerating && !hasFile) {
          for (const card of cards) prepareVideoCard(card, cardState);
          if (resumeSupported && !resumeThread && cardTypes.includes('video')
              && !approvalPending() && Date.now() - changed >= 60000) {
            return { observeAgain: true, recoverTab: true, error: 'Đang mở lại thẻ video trong lượt chat đã gửi.' };
          }
        }
        if (source !== playerSource) {
          playerSource = source;
          playerChanged = Date.now();
        }
        if (!playerSource && !isGenerating && hasAttachmentSlot && document.visibilityState !== 'visible' && Date.now() - lastWake >= 2500) {
          lastWake = Date.now();
          await wakeSelf();
        }
        const settleMs = kind === 'image' ? 400 : 1200;
        if (playerSource && Date.now() - playerChanged >= settleMs) {
          liveStage = 'Đang tải ' + kind + ' từ tab Muse về Studio...';
          try {
            await uploadMedia(id, playerSource, kind, deadline);
            return kind === 'video' ? { reply, media, videoUploaded: true } : { reply, media, mediaUploaded: true };
          } catch (error) {
            if (hasFile) return { reply, media };
            return { observeAgain: resumeSupported, recoverTab: true,
              error: 'Muse đã hiển thị kết quả, nhưng chưa lấy được tệp: ' + error.message };
          } finally {
            for (const card of cards) {
              const dialog = cardState.viewers.get(card)?.();
              if (!dialog?.isConnected || !visible(dialog)) continue;
              const video = dialog.querySelector('video');
              if (!video || !mediaSources(video).includes(playerSource)) continue;
              const close = Array.from(dialog.querySelectorAll('button,[role="button"]')).find(btn =>
                /^(?:close|đóng)$/iu.test((btn.getAttribute('aria-label') || btn.title || btn.innerText || '').trim()));
              if (close && visible(close)) close.click();
            }
          }
        }
      }
      if (!isGenerating && (kind ? hasFile : reply) && Date.now() - changed >= 2000) {
        return { reply, media };
      }
      if (kind === 'video' && !isGenerating && !playerSource && !hasFile && Date.now() - changed >= 5000
          && terminalVideoReply(reply)) {
        return { reply, media };
      }
      if (kind === 'image' && !isGenerating && reply && !hasFile && !playerSource && !hasAttachmentSlot
          && Date.now() - changed >= 5000
          && (!resumeSupported || /^(?:(?:tôi |mình )?không thể (?:tạo|vẽ)|I (?:can[’']t|cannot|couldn[’']t) (?:generate|create|draw)|(?:content )?policy)/iu.test(reply.trim()))) {
        return { reply, media };
      }
      await delay(400);
    }
    if (approvalPending()) return { needsApproval: true };
    const stopBtn = document.querySelector(STOP);
    if (!resumeSupported && visible(stopBtn)) {
      try { stopBtn.click(); } catch {}
      await delay(300);
    }
    return { timedOut: true, recoverTab: resumeSupported || (!trackedAnswers.length && !playerSource) };
  }

  function hasDraft(input) {
    if (!input) return false;
    const root = composerRoot(input);
    return !!((input.value ?? input.textContent ?? '').trim()
      || root?.querySelector('input[type="file"]')?.files?.length
      || root?.querySelector('[data-testid^="hatch-composer-attachment-"]'));
  }

  async function poll(activeId) {
    const needsApproval = approvalPending();
    const awaitingLogin = !activeId && loginRequired();
    const field = editor();
    const draft = !activeId && hasDraft(field);
    const blocked = !activeId && (needsApproval || generating() || awaitingLogin || draft);
    const usable = activeId ? !!field : readyToLease(blocked ? null : field, Date.now());
    const availability = awaitingLogin ? 'login_required' : needsApproval ? 'approval_required'
      : draft ? 'draft' : blocked ? 'busy_page' : booting() || (!usable && stableEditor) ? 'booting'
        : usable ? 'ready' : 'composer_missing';
    const input = !activeId && availability === 'ready' && field;
    const composer = input && composerRoot(input);
    const canUpdate = !!composer && !document.hasFocus() && !(input.value ?? input.textContent ?? '').trim()
      && !composer.querySelector('[data-testid*="attachment"], input[type="file"]:focus')
      && !composer.querySelector('input[type="file"]')?.files?.length;
    const safeToWake = availability === 'composer_missing' && !activeId && !blocked
      && !document.hasFocus() && document.readyState === 'complete'
      && !document.querySelector('input[type="password"],dialog[open],[role="dialog"],[data-testid^="hatch-composer-attachment-"]')
      && !all('input:not([type="hidden"]),textarea,[contenteditable="true"],[role="textbox"]')
        .some(field => field.files?.length || (field.value ?? field.textContent ?? '').trim());
    if (safeToWake && Date.now() - lastActivation > 30000 && !hydratedComposer(field)) {
      const surface = composerPlaceholder();
      if (surface && !surface.closest('button,a,form[action]') && !surface.value
          && !surface.isContentEditable && !surface.querySelector('button,a')) {
        lastActivation = Date.now();
        surface.focus({preventScroll:true});
        surface.click();
      }
    }
    return chrome.runtime.sendMessage({
      type: 'poll', tab, ready: !blocked && availability === 'ready', protocol: 2, mainChat: true,
      needsApproval, blocked, availability, resumeCapable: true, activeId, activeThread, turnEvidence,
      stage: liveStage, canUpdate, safeToWake,
      refreshBeforeSend: canUpdate && Date.now() - lastWorkAt >= 90000,
    })
      .catch(() => null);
  }

  const RELOAD_ERRORS = new Set([
    'Chat chính của Muse chưa sẵn sàng.',
    'Không tìm thấy nút gửi trong tab Muse.',
    'Ô chat Muse đã thay đổi. Hãy thử lại.',
  ]);

  async function loop() {
    // Wait for history and the connection to settle before accepting work.
    await delay(6000);
    while (true) {
      const response = await poll();
      const command = response?.data?.command;
      if (!command) {
        await delay(response?.data?.enabled ? 800 : response ? 4000 : 1500);
        continue;
      }
      if (command.resumeThread) {
        let target;
        try { target = resumeDestination(command, location); }
        catch { await delay(4000); continue; }
        if (target) {
          location.replace(target);
          return;
        }
      }
      let activeRun = true;
      const heartbeat = (async () => {
        while (activeRun) {
          await delay(4000);
          if (!activeRun) break;
          await poll(command.id);
        }
      })();
      let result;
      try {
        result = await run(command);
      } catch (error) {
        result = { error: error.message, recoverTab: RELOAD_ERRORS.has(error.message) };
      }
      liveStage = 'Đang chuyển kết quả về Studio';
      try {
        await sendWithRetry({
          type: 'result', result: { ...result, id: command.id, tab },
        });
      } finally {
        activeRun = false;
        if (!result.error && !result.timedOut && !result.observeAgain) lastWorkAt = Date.now();
        liveStage = '';
        activeThread = undefined;
        turnEvidence = undefined;
        await heartbeat.catch(() => {});
      }
    }
  }

  for (const type of ['pointerdown', 'keydown']) {
    document.addEventListener?.(type, event => {
      if (event.isTrusted) interactionCount++;
    }, true);
  }
  void loop();
})();
