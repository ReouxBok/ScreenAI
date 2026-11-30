// page-snapshot.js — Functions injected in a tab to read it (TEAM-724, `browser.read_page`).
//
// Each exported function is passed to chrome.scripting.executeScript({func}) and runs in
// the extension's ISOLATED world of one frame of the tab: the top frame, or (TEAM-751,
// `browser.v2+frames`) a child frame the service worker targets by its documentId.
// Chrome serialises the function source, so every function here is SELF-CONTAINED: it
// must not use anything from this module's scope.
//
// The page map (element ids e1, e2… -> live elements) lives in that isolated world
// (`globalThis.__limovaBrowserMaps`), which persists per document and per extension.
// It is NEVER written as attributes on the page: the page can neither read the map nor
// move an id onto another element. A new read_page replaces the map; a navigation drops
// the isolated world, so an older snapshot_id answers `stale_snapshot`.
//
// Each frame keeps its own map in its own isolated world, with plain ids (`e3`); the
// service worker adds the frame prefix (`fr2.e3`) and remembers which frame and which
// document each prefix names, so a frame that navigated answers `stale_snapshot`.
//
// File inputs (TEAM-751, `browser.v2+upload`) are listed even when the page hides them
// behind a styled label or button, named after that label or button.
//
// Privacy: field values are never returned. A field only reports `state` (empty, filled
// or sensitive); a select its chosen option label; a checkbox its `checked`; a file
// input how many files it holds, never their names. Text typed in editable areas is cut
// out of the page text. URLs are origin + pathname only.

export function pageSnapshot(options) {
  // 2: descriptor fields for read_page (TEAM-731).
  // 3: file inputs and their openers, frame paths (TEAM-751).
  // 4: checkboxes hidden behind a styled box, a name for unnamed controls, controls
  //    only a pop-up attribute or a tabindex marks (DEL-2348).
  // 5: calendar cells, ARIA state, pagination, modal surface, occlusion, open shadow
  //    roots, the window's own scroll region (DEL-2348, navigation).
  // 7: robot checks in front of the page (`blocked_by_site`), a page-sized « dialog » is
  //    no surface (DEL-2348, live tests).
  const KIT_VERSION = 7;

  function buildKit() {
    const SENSITIVE_HINT = /(pass(?:word|wd|code|phrase)?\b|mot[ -]de[ -]passe|contrase|\bpin\b|\bcvv\d?\b|\bcvc\d?\b|\bcvn\b|security code|code de s[ée]curit|card.?num|num[ée]ro de carte|carte bancaire|credit.?card|\bcc.?num|\biban\b|\botp\b|one.?time|code de v[ée]rification|verification code|\b2fa\b|\bmfa\b|code (?:re[çc]u|sms)|\bsecret\b|api.?key|\btoken\b)/i;
    const TEXT_INPUT_TYPES = ['', 'text', 'email', 'tel', 'url', 'search', 'number', 'password', 'date', 'datetime-local', 'month', 'week', 'time'];
    const CHECKABLE_TYPES = ['checkbox', 'radio'];
    const BUTTON_TYPES = ['submit', 'button', 'reset', 'image'];

    function clean(text, max) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim();
      return max && value.length > max ? `${value.slice(0, max - 1)}…` : value;
    }

    function normalize(text) {
      return String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
        .replace(/[’'`´]/g, ' ').replace(/[^a-z0-9@]+/g, ' ').trim();
    }

    function inputType(el) {
      return el instanceof HTMLInputElement ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    }

    function editableRoot(el) {
      return el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable);
    }

    function isEditable(el) {
      if (el instanceof HTMLTextAreaElement) return true;
      if (el instanceof HTMLInputElement) return TEXT_INPUT_TYPES.includes(inputType(el));
      return editableRoot(el) || ['textbox', 'searchbox'].includes(el.getAttribute('role') || '') && el.isContentEditable;
    }

    function isRendered(el) {
      if (!el || !el.isConnected) return false;
      if (typeof el.checkVisibility === 'function') {
        if (!el.checkVisibility({ checkVisibilityCSS: true })) return false;
      } else {
        for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
          if (node.hidden) return false;
        }
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }

    function isDisabled(el) {
      if (el.disabled === true) return true;
      if (el.getAttribute('aria-disabled') === 'true') return true;
      return Boolean(el.closest && el.closest('fieldset[disabled]') && (el.form !== undefined));
    }

    function roleOf(el) {
      const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      if (tag === 'input') {
        const type = inputType(el);
        if (type === 'search') return 'searchbox';
        if (CHECKABLE_TYPES.includes(type)) return type;
        if (BUTTON_TYPES.includes(type) || type === 'file') return 'button';
        if (type === 'range') return 'slider';
        return 'textbox';
      }
      if (el.isContentEditable) return 'textbox';
      if (el.matches?.('[data-date], [data-day], [data-iso], td[data-value]')) return 'gridcell';
      // A div the page made clickable: a pop-up opener, an onclick, or a tab stop.
      if (el.hasAttribute('aria-haspopup') || el.hasAttribute('aria-expanded') || el.hasAttribute('onclick')
        || (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1')) return 'button';
      return 'generic';
    }

    // Text of a node without the form controls inside it (a textarea's text is its value).
    function textWithoutControls(node) {
      if (!node) return '';
      const clone = node.cloneNode(true);
      clone.querySelectorAll?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), script, style').forEach(child => child.remove());
      return clone.textContent || '';
    }

    function visibleText(el) {
      const text = typeof el.innerText === 'string' ? el.innerText : el.textContent;
      return text || '';
    }

    function nameOf(el) {
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = labelledBy.split(/\s+/).map(id => textWithoutControls(el.getRootNode?.()?.getElementById?.(id) || document.getElementById(id))).join(' ');
        if (clean(text)) return clean(text, 120);
      }
      const aria = el.getAttribute('aria-label');
      if (clean(aria)) return clean(aria, 120);
      const tag = el.tagName.toLowerCase();
      const isControl = tag === 'input' || tag === 'select' || tag === 'textarea';
      if (isControl) {
        const type = inputType(el);
        if (tag === 'input' && ['submit', 'button', 'reset'].includes(type)) {
          return clean(el.value || (type === 'submit' ? 'Envoyer' : type === 'reset' ? 'Réinitialiser' : ''), 120);
        }
        if (tag === 'input' && type === 'image') return clean(el.getAttribute('alt') || el.getAttribute('title') || 'Envoyer', 120);
        const labels = el.labels ? [...el.labels] : [];
        const labelText = clean(labels.map(textWithoutControls).join(' '));
        if (labelText) return clean(labelText, 120);
        if (type === 'file') {
          // A hidden file input is named after the button the person clicks (TEAM-751).
          const opener = fileOpenerOf(el);
          const openerName = opener ? nameOf(opener) : '';
          if (openerName) return openerName;
          if (clean(el.getAttribute('title'))) return clean(el.getAttribute('title'), 120);
          // A drop area's own words (« Glissez vos fichiers ici »), when they are short.
          const around = el.parentElement && !isRendered(el) ? clean(textWithoutControls(el.parentElement)) : '';
          if (around && around.length <= 80) return around;
          return clean(el.getAttribute('name') || 'Choisir un fichier', 120);
        }
        const fallback = el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '';
        return clean(fallback, 120);
      }
      if (el.isContentEditable) {
        // Never the editable text itself: that is what the person typed.
        return clean(el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || el.getAttribute('title') || 'Zone de texte', 120);
      }
      const text = clean(visibleText(el));
      // A bare day number in a calendar says which month it belongs to.
      if (text && /^\d{1,2}$/.test(text) && el.closest('[role="grid"], table, [class*="calendar" i], [class*="datepicker" i]')) return calendarNameOf(el, text);
      if (text) return clean(text, 120);
      const img = el.querySelector?.('img[alt]');
      if (img && clean(img.getAttribute('alt'))) return clean(img.getAttribute('alt'), 120);
      const svgTitle = el.querySelector?.('svg title');
      if (svgTitle && clean(svgTitle.textContent)) return clean(svgTitle.textContent, 120);
      return clean(el.getAttribute('title') || '', 120);
    }

    function isSensitive(el, name) {
      if (!isEditable(el) && !(el instanceof HTMLSelectElement)) return false;
      if (inputType(el) === 'password') return true;
      const tokens = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
      if (tokens.some(token => token.startsWith('cc-') || ['one-time-code', 'current-password', 'new-password'].includes(token))) return true;
      const hay = [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), name ?? nameOf(el)]
        .filter(Boolean).join(' ');
      return SENSITIVE_HINT.test(hay);
    }

    function fieldState(el) {
      if (isSensitive(el)) return 'sensitive';
      if (el instanceof HTMLSelectElement) return el.selectedIndex >= 0 && el.value !== '' ? 'filled' : 'empty';
      if (el instanceof HTMLInputElement) {
        const type = inputType(el);
        if (CHECKABLE_TYPES.includes(type)) return el.checked ? 'filled' : 'empty';
        if (type === 'file') return el.files && el.files.length ? 'filled' : 'empty';
        return el.value !== '' ? 'filled' : 'empty';
      }
      if (el instanceof HTMLTextAreaElement) return el.value !== '' ? 'filled' : 'empty';
      if (el.isContentEditable) return clean(el.textContent) ? 'filled' : 'empty';
      return null;
    }

    function hostOf(url) {
      try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) { return ''; }
    }

    function formInfo(form) {
      if (!form) return null;
      let actionOrigin = null;
      let external = false;
      try {
        const action = new URL(form.getAttribute('action') || location.href, location.href);
        if (action.protocol === 'http:' || action.protocol === 'https:') {
          actionOrigin = action.origin;
          external = hostOf(action.href) !== hostOf(location.href);
        }
      } catch (_) { /* invalid action: same page */ }
      const method = (form.getAttribute('method') || 'get').toLowerCase() === 'post' ? 'post' : (form.getAttribute('method') || 'get').toLowerCase() === 'dialog' ? 'dialog' : 'get';
      const passwords = form.querySelectorAll('input[type="password"]').length;
      return {
        method,
        // DEL-2348: a search box (role=search, or one text field and nothing private):
        // pressing Enter there runs a search, it sends nothing in the person's name.
        is_search: isSearchForm(form, passwords),
        action_origin: actionOrigin,
        external,
        has_password: passwords > 0,
        has_new_password: passwords > 1 || Boolean(form.querySelector('[autocomplete~="new-password"]')),
        has_card: Boolean(form.querySelector('[autocomplete^="cc-"], [autocomplete*=" cc-"]'))
          || [...form.querySelectorAll('input')].some(input => /card.?num|num[ée]ro de carte|\bcvv\b|\bcvc\b/i.test(`${input.name} ${input.id}`))
      };
    }

    function isSearchForm(form, passwords) {
      if (passwords > 0) return false;
      if (form.getAttribute('role') === 'search' || form.closest?.('[role="search"], search')) return true;
      const fields = [...form.querySelectorAll('input, textarea, select')]
        .filter(field => !(field instanceof HTMLInputElement) || !['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio'].includes(field.type));
      return fields.length === 1 && fields[0] instanceof HTMLInputElement && ['search', 'text', ''].includes(fields[0].type)
        && /\b(?:search|recherche|rechercher|buscar|query|q)\b/i.test(`${fields[0].name} ${fields[0].id} ${fields[0].getAttribute('aria-label') || ''} ${fields[0].placeholder || ''} ${form.getAttribute('action') || ''}`);
    }

    function formOf(el) {
      if (el instanceof HTMLFormElement) return el;
      return el.form || el.closest?.('form') || null;
    }

    function submitsForm(el) {
      const form = formOf(el);
      if (!form || el instanceof HTMLFormElement) return false;
      if (el instanceof HTMLButtonElement) return (el.getAttribute('type') || 'submit').toLowerCase() === 'submit';
      if (el instanceof HTMLInputElement) return ['submit', 'image'].includes(inputType(el));
      return false;
    }

    function safeHref(el) {
      if (!(el instanceof HTMLAnchorElement) || !el.href) return null;
      try {
        const url = new URL(el.href, location.href);
        return url.protocol === 'http:' || url.protocol === 'https:' ? `${url.origin}${url.pathname}` : null;
      } catch (_) { return null; }
    }

    function inViewport(rect) {
      return rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    }

    function pagePath() {
      return `${location.origin}${location.pathname}`;
    }

    // ------------------------------------------------------------------ file inputs (TEAM-751)

    function isFileInput(el) {
      return el instanceof HTMLInputElement && inputType(el) === 'file';
    }

    function opensFiles(node) {
      if (!(node instanceof Element) || isFileInput(node)) return false;
      if (node instanceof HTMLLabelElement || node instanceof HTMLButtonElement || node instanceof HTMLAnchorElement) return true;
      return ['button', 'link'].includes((node.getAttribute('role') || '').trim());
    }

    // The visible control a person clicks to open a hidden file input: its label, a
    // button whose aria-controls names it, the button right next to it, or a button-like
    // parent. Null when there is none, or none is shown.
    function fileOpenerOf(input) {
      const candidates = input.labels ? [...input.labels] : [];
      if (input.id) {
        for (const node of document.querySelectorAll('[aria-controls]')) {
          if ((node.getAttribute('aria-controls') || '').split(/\s+/).includes(input.id)) candidates.push(node);
        }
      }
      for (const sibling of [input.previousElementSibling, input.nextElementSibling]) {
        if (opensFiles(sibling)) candidates.push(sibling);
      }
      if (opensFiles(input.parentElement)) candidates.push(input.parentElement);
      return candidates.find(node => isRendered(node)) || null;
    }

    // A file input is listed when the person can reach it: shown, behind a shown opener,
    // or hidden inside a shown container (a drop area keeps its input display: none).
    function fileReachable(input) {
      if (isRendered(input)) return true;
      if (fileOpenerOf(input)) return true;
      const parent = input.parentElement;
      return Boolean(parent && isRendered(parent));
    }

    // The file input an upload names: the input itself, a label's control, a single file
    // input inside the element, its aria-controls, a file input right next to it, or
    // the only file input among its siblings. A neighbour only counts when it has no
    // other opener: a drop area next to another field's input is not that field.
    // Null: the element may be a drop area.
    function fileInputFor(el) {
      if (isFileInput(el)) return el;
      if (el instanceof HTMLLabelElement && isFileInput(el.control)) return el.control;
      const nested = [...(el.querySelectorAll?.('input') || [])].filter(isFileInput);
      if (nested.length === 1) return nested[0];
      for (const id of (el.getAttribute('aria-controls') || '').split(/\s+/).filter(Boolean)) {
        const node = document.getElementById(id);
        if (isFileInput(node)) return node;
      }
      const owned = input => {
        const opener = fileOpenerOf(input);
        return !opener || opener === el;
      };
      for (const sibling of [el.nextElementSibling, el.previousElementSibling]) {
        if (isFileInput(sibling) && owned(sibling)) return sibling;
      }
      const siblings = el.parentElement ? [...el.parentElement.children].filter(isFileInput) : [];
      return siblings.length === 1 && owned(siblings[0]) ? siblings[0] : null;
    }

    function uploadTargetOf(el) {
      const input = fileInputFor(el);
      if (!input) return { kind: 'drop', accept: '', multiple: true, disabled: false };
      return {
        kind: 'input',
        accept: clean(input.getAttribute('accept') || '', 200),
        multiple: input.multiple === true,
        disabled: isDisabled(input)
      };
    }

    // ------------------------------------------------------------------ hidden checkboxes (DEL-2348)

    function isCheckableInput(el) {
      return el instanceof HTMLInputElement && CHECKABLE_TYPES.includes(inputType(el));
    }

    // What the page shows for a checkbox or radio it hides behind a styled box: its
    // shown label, or the shown box around it. Null when nothing is shown.
    function checkableWrapperOf(input) {
      const labels = input.labels ? [...input.labels] : [];
      const label = labels.find(node => isRendered(node));
      if (label) return label;
      let node = input.parentElement;
      for (let depth = 0; node && depth < 2; depth += 1, node = node.parentElement) {
        if (node === document.body || node === document.documentElement) break;
        if (isRendered(node)) return node;
      }
      return null;
    }

    function checkableReachable(input) {
      return isRendered(input) || Boolean(checkableWrapperOf(input));
    }

    // Where a person sees the control: the control itself, or what the page shows for it.
    function shownBoxOf(el) {
      if (isFileInput(el) && !isRendered(el)) return fileOpenerOf(el) || el.parentElement || el;
      if (isCheckableInput(el) && !isRendered(el)) return checkableWrapperOf(el) || el;
      return el;
    }

    // ------------------------------------------------------------------ unnamed controls (DEL-2348)

    const TOOLTIP_ATTRIBUTES = ['data-tooltip', 'data-tip', 'data-original-title', 'data-title', 'data-label', 'data-tooltip-content', 'mattooltip'];
    const ICON_CLASS = /(?:^|\s)(?:icon|fa|lucide|bi|mdi|ti|ri|ph|heroicon|tabler)-([a-z][a-z0-9-]{1,30})/i;

    function iconWord(value) {
      return clean(String(value || '').replace(/^.*#/, '').replace(/^(?:icon|ic|i)[-_]/i, '').replace(/[-_]+/g, ' '), 40);
    }

    // The words a page gives an icon-only control somewhere else than its name.
    function iconHintOf(el) {
      for (const attribute of TOOLTIP_ATTRIBUTES) {
        const value = clean(el.getAttribute(attribute) || '', 60);
        if (value) return value;
      }
      const describedBy = el.getAttribute('aria-describedby');
      if (describedBy) {
        const text = clean(describedBy.split(/\s+/).map(id => textWithoutControls(document.getElementById(id))).join(' '), 60);
        if (text) return text;
      }
      const labelled = el.querySelector?.('svg[aria-label], [role="img"][aria-label]');
      if (labelled && clean(labelled.getAttribute('aria-label'))) return clean(labelled.getAttribute('aria-label'), 60);
      // Never a field's own contents: a pre-filled <textarea> keeps its text in textContent.
      if (!isEditable(el) && !(el instanceof HTMLSelectElement) && el.textContent && clean(el.textContent) && !clean(visibleText(el))) return clean(el.textContent, 60);
      const use = el.querySelector?.('use');
      const ref = use && (use.getAttribute('href') || use.getAttribute('xlink:href'));
      if (ref && iconWord(ref)) return iconWord(ref);
      const icons = [el, ...(el.querySelectorAll?.('svg, i, span, img') || [])].slice(0, 6);
      for (const node of icons) {
        const named = node.getAttribute?.('data-icon') || node.getAttribute?.('data-testid') || '';
        if (named && iconWord(named)) return iconWord(named);
        const match = ICON_CLASS.exec(typeof node.className === 'string' ? node.className : node.getAttribute?.('class') || '');
        if (match && iconWord(match[1])) return iconWord(match[1]);
      }
      return '';
    }

    function kindOf(el) {
      if (isCheckableInput(el)) return inputType(el) === 'radio' ? 'bouton radio' : 'case à cocher';
      const role = roleOf(el);
      if (role === 'checkbox' || role === 'switch' || role === 'menuitemcheckbox') return 'case à cocher';
      if (role === 'radio' || role === 'menuitemradio') return 'bouton radio';
      if (role === 'link') return 'lien icône';
      if (role === 'menuitem' || role === 'option' || role === 'treeitem' || role === 'tab') return 'élément sans nom';
      if (isEditable(el) || el instanceof HTMLSelectElement) {
        const type = inputType(el);
        return type && type !== 'text' ? `champ (${type})` : 'champ';
      }
      return 'bouton icône';
    }

    // The words a generated name uses for a page region (French, like the rest of it).
    const LANDMARK_WORDS = {
      dialog: 'fenêtre', navigation: 'navigation', search: 'recherche', main: 'contenu principal',
      complementary: 'contenu annexe', banner: 'en-tête de la page', contentinfo: 'pied de page'
    };

    // A stable name for a control the page left unnamed, built from what a person sees
    // around it: « case à cocher (en-tête du tableau) », « bouton icône « more » (Factures) ».
    // Never a value. The same element gets the same name at read time and at action time.
    function generatedNameOf(el) {
      return generatedPartsOf(el).name;
    }

    // The generated name, and its own part (kind and hint, without the « (where) » text
    // around it), which is what the extension's risk reading judges.
    function generatedPartsOf(el) {
      const box = shownBoxOf(el);
      let hint = iconHintOf(el);
      if (!hint && box !== el) hint = clean(box.getAttribute?.('aria-label') || box.getAttribute?.('title') || textWithoutControls(box), 60);
      let where = '';
      const row = el.closest?.('tr, [role="row"]');
      if (el.closest?.('thead, th, [role="columnheader"]')) where = 'en-tête du tableau';
      else if (row) {
        // A row's own checkbox or icon is named after the row (its first other cell).
        const cell = [...row.querySelectorAll('th, td, [role="cell"], [role="gridcell"], [role="rowheader"]')]
          .find(node => !node.contains(el) && headingText(node));
        where = cell ? clean(headingText(cell), 50) : '';
      }
      if (!where) where = clean(nearbyOf(el) || LANDMARK_WORDS[landmarkOf(el)] || '', 50);
      const own = `${kindOf(el)}${hint ? ` « ${hint} »` : ''}`;
      return { own: clean(own, 120), name: clean(`${own}${where ? ` (${where})` : ''}`, 120) };
    }

    // The name read_page gives and every action checks: the accessible name, or a
    // generated one when the page gives none.
    function displayNameOf(el) {
      return nameOf(el) || generatedNameOf(el);
    }

    // ------------------------------------------------------------------ frames (TEAM-751)

    // This frame's index chain from the top frame (`[]` for the top frame), the way
    // read_page's `frames[].path` and a recording's `target.frame.path` say it. Indexes
    // are positions in the parent's window.frames, readable even across origins.
    function framePath() {
      const path = [];
      let win = window;
      for (let depth = 0; depth < 12 && win !== win.parent; depth += 1) {
        const parent = win.parent;
        let index = -1;
        try {
          for (let i = 0; i < parent.length; i += 1) {
            if (parent[i] === win) { index = i; break; }
          }
        } catch (_) { return null; }
        if (index < 0) return null;
        path.unshift(index);
        win = parent;
      }
      return path;
    }

    function frameOrigin() {
      const origin = typeof self.origin === 'string' ? self.origin : location.origin;
      return origin && origin !== 'null' ? origin : location.origin;
    }

    function describe(el) {
      const accessible = nameOf(el);
      const generated = accessible ? null : generatedPartsOf(el);
      const name = accessible || generated.name;
      const form = formOf(el);
      const file = isFileInput(el);
      const checkable = isCheckableInput(el);
      // A hidden file input is placed where its opener (or its parent) is; a hidden
      // checkbox where its styled box is (DEL-2348).
      const placed = shownBoxOf(el);
      const rect = placed.getBoundingClientRect();
      return {
        name,
        generated_name: !accessible,
        own_name: generated ? generated.own : null,
        role: roleOf(el),
        tag: el.tagName.toLowerCase(),
        type: el instanceof HTMLInputElement ? inputType(el) : null,
        editable: isEditable(el),
        is_select: el instanceof HTMLSelectElement,
        is_checkable: checkable,
        sensitive: isSensitive(el, accessible),
        disabled: isDisabled(el),
        rendered: file ? fileReachable(el) : checkable ? checkableReachable(el) : isRendered(el),
        is_file: file,
        multiline: el instanceof HTMLTextAreaElement || Boolean(el.isContentEditable),
        submits: submitsForm(el),
        is_form: el instanceof HTMLFormElement,
        in_form: Boolean(form),
        form: formInfo(form),
        // DEL-2348: a search field (type=search, role=searchbox, or the field of a search form).
        is_search: roleOf(el) === 'searchbox' || Boolean(form && formInfo(form)?.is_search && el instanceof HTMLInputElement),
        href: safeHref(el),
        download: el.hasAttribute?.('download') || false,
        in_viewport: inViewport(rect)
      };
    }

    // ------------------------------------------------------------------ descriptors
    // TEAM-731: an element described the way a person finds it again. Never a selector, an XPath, coordinates or a DOM
    // index, and never a field's value. Same limits as the server's TargetDescriptor.

    function labelOf(el) {
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = clean(labelledBy.split(/\s+/).map(id => textWithoutControls(el.getRootNode?.()?.getElementById?.(id) || document.getElementById(id))).join(' '));
        if (text) return clean(text, 200);
      }
      const labels = el.labels ? [...el.labels] : [];
      return clean(labels.map(textWithoutControls).join(' '), 200);
    }

    // Ids frameworks make up (`:r1f:`, `ember123`, hashes, long digit runs) change at
    // every build or render: useless, even misleading, to find the element again.
    function stableId(id) {
      const value = String(id || '');
      if (!value || value.length > 60) return '';
      if (/\d{4,}/.test(value) || /[:]/.test(value) || /[0-9a-f]{8,}/i.test(value)) return '';
      if (/^(?:ember|ext-gen|yui_|react-|mui-|radix-|headlessui-|downshift-|rc_select_|rc-tabs-|__next|j_id|ctl\d)/i.test(value)) return '';
      if (/^[a-z]{0,3}\d+$/i.test(value)) return '';
      return value;
    }

    function landmarkOf(el) {
      const dialog = el.closest?.('dialog, [role="dialog"], [role="alertdialog"]');
      if (dialog) return 'dialog';
      const pairs = [
        ['nav, [role="navigation"]', 'navigation'],
        ['[role="search"]', 'search'],
        ['main, [role="main"]', 'main'],
        ['aside, [role="complementary"]', 'complementary'],
        ['header, [role="banner"]', 'banner'],
        ['footer, [role="contentinfo"]', 'contentinfo']
      ];
      for (const [selector, name] of pairs) {
        if (el.closest?.(selector)) return name;
      }
      return '';
    }

    function headingText(node) {
      return clean(textWithoutControls(node), 300);
    }

    // The closest heading, legend, column header or card title; in a table row, the
    // row's first cell (the « Modifier » of the third line names that line).
    function nearbyOf(el) {
      const row = el.closest?.('tr, [role="row"]');
      if (row) {
        const first = row.querySelector('th, td, [role="cell"], [role="gridcell"], [role="rowheader"]');
        if (first && !first.contains(el)) {
          const text = headingText(first);
          if (text) return text;
        }
      }
      const fieldset = el.closest?.('fieldset');
      const legend = fieldset?.querySelector('legend');
      if (legend && !legend.contains(el) && headingText(legend)) return headingText(legend);
      const HEADINGS = 'h1, h2, h3, h4, h5, h6, [role="heading"], legend, caption';
      let node = el.parentElement;
      for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
        const found = [...node.querySelectorAll(HEADINGS)]
          .filter(heading => !heading.contains(el) && (heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
        const nearest = found.at(-1);
        if (nearest && headingText(nearest)) return headingText(nearest);
      }
      return '';
    }

    function testIdOf(el) {
      for (const attribute of ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy']) {
        const value = el.getAttribute(attribute);
        if (value) return clean(value, 100);
      }
      return '';
    }

    function hintsOf(el) {
      const hints = {};
      if (el instanceof HTMLInputElement) hints.input_type = clean(inputType(el), 30);
      const name = el.getAttribute('name');
      if (name && (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement || el instanceof HTMLButtonElement)) {
        hints.input_name = clean(name, 100);
      }
      const autocomplete = (el.getAttribute('autocomplete') || '').trim().toLowerCase();
      if (autocomplete && autocomplete !== 'on' && autocomplete !== 'off') hints.autocomplete = clean(autocomplete, 60);
      const testid = testIdOf(el);
      if (testid) hints.testid = testid;
      const id = stableId(el.id);
      if (id) hints.id_attr = id;
      const href = safeHref(el);
      if (href) hints.href_path = href.slice(0, 500);
      const landmark = landmarkOf(el);
      if (landmark) hints.landmark = landmark;
      return hints;
    }

    function formRefOf(form) {
      if (!form) return null;
      const info = formInfo(form);
      const heading = form.querySelector('h1, h2, h3, h4, legend');
      const name = clean(form.getAttribute('aria-label') || (form.getAttribute('aria-labelledby') && labelOf(form))
        || form.getAttribute('name') || (heading ? textWithoutControls(heading) : ''), 100);
      const ref = {};
      if (name) ref.name = name;
      if (info?.action_origin) ref.action_origin = info.action_origin;
      if (info?.method) ref.method = info.method;
      return Object.keys(ref).length ? ref : null;
    }

    // The fields read_page adds next to each element.
    function descriptorFields(el) {
      const out = {};
      const isField = el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement || el.isContentEditable;
      if (isField) {
        const label = labelOf(el);
        if (label) out.label = label;
        const placeholder = clean(el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '', 200);
        if (placeholder) out.placeholder = placeholder;
      }
      const nearby = nearbyOf(el);
      if (nearby) out.nearby = nearby;
      const hints = hintsOf(el);
      if (Object.keys(hints).length) out.hints = hints;
      return out;
    }

    // A recording `target`: role, name, tag, text, label, placeholder, nearby, hints,
    // form and ordinal (its rank among same-role, same-name elements, from 0).
    function targetOf(el) {
      const role = roleOf(el);
      const name = nameOf(el);
      const target = { role: clean(role, 40), name: clean(name, 200), tag: el.tagName.toLowerCase().slice(0, 20) };
      const isField = el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement || el.isContentEditable;
      if (!isField) {
        const text = clean(visibleText(el), 200);
        if (text && normalize(text) !== normalize(name)) target.text = text;
      }
      Object.assign(target, descriptorFields(el));
      const form = formRefOf(formOf(el));
      if (form) target.form = form;
      if (name) {
        let ordinal = 0;
        let counted = 0;
        const wanted = normalize(name);
        for (const other of document.querySelectorAll('a[href], button, input, select, textarea, summary, [role], [contenteditable]:not([contenteditable="false"])')) {
          if (other === el) break;
          if (counted++ > 3000) { ordinal = null; break; }
          if (roleOf(other) === role && normalize(nameOf(other)) === wanted && isRendered(other)) ordinal += 1;
        }
        if (ordinal !== null) target.ordinal = Math.min(ordinal, 500);
      }
      for (const key of Object.keys(target)) {
        if (target[key] === '' || target[key] === null) delete target[key];
      }
      return target;
    }

    // Every control read_page lists (DEL-2348: also the ones only a pop-up attribute, an
    // onclick or a tab stop marks).
    const BASE_SELECTOR = [
      'a[href]', 'button', 'input', 'textarea', 'select', 'summary',
      '[contenteditable]:not([contenteditable="false"])',
      '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
      '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]',
      '[role="option"]', '[role="combobox"]', '[role="textbox"]', '[role="searchbox"]', '[role="slider"]', '[role="treeitem"]'
    ].join(', ');
    // DEL-2348: controls only a pop-up attribute, an onclick or a tab stop marks.
    const MARKED_SELECTOR = '[aria-haspopup]:not([aria-haspopup="false"]), [aria-expanded], [onclick], [tabindex]:not([tabindex="-1"])';
    // Navigation (DEL-2348): the day cells of a calendar, which pages often leave as a
    // plain cell with a date attribute, never a button.
    const CALENDAR_SELECTOR = '[role="gridcell"], [data-date], [data-day], [data-iso], td[data-value]';
    const INTERACTIVE_SELECTOR = `${BASE_SELECTOR}, ${MARKED_SELECTOR}, ${CALENDAR_SELECTOR}`;
    const MARKED_ONLY_MAX_TEXT = 80;
    const CALENDAR_CELL_MAX_TEXT = 40;

    function isCalendarCell(el) {
      return el.matches(CALENDAR_SELECTOR) && !el.matches(BASE_SELECTOR);
    }

    // Can a person reach this control? Shown, or (file inputs and checkboxes) shown
    // through what the page puts in front of it. A control only a pop-up attribute, an
    // onclick or a tab stop marks counts when it has no other role (a scrolling region,
    // a dialog, a list is not a control) and its own text is short (a whole card is not).
    // A calendar cell counts when it holds no other control (its button is listed
    // instead) and only a day's worth of text.
    function reachable(el) {
      if (isFileInput(el)) return fileReachable(el);
      if (isCheckableInput(el)) return checkableReachable(el);
      if (!isRendered(el)) return false;
      if (isCalendarCell(el)) {
        if (el.querySelector('a[href], button, input, [role="button"], [role="link"], [role="option"]')) return false;
        const text = clean(visibleText(el));
        return Boolean(text || el.getAttribute('aria-label')) && text.length <= CALENDAR_CELL_MAX_TEXT;
      }
      if (!el.matches(BASE_SELECTOR)) {
        if (el.hasAttribute('role')) return false;
        if (clean(visibleText(el)).length > MARKED_ONLY_MAX_TEXT) return false;
      }
      return true;
    }

    // The month a day cell belongs to: the grid's own name, a table caption, or the
    // nearest heading of the calendar around it (« janvier 2027 »).
    function calendarCaptionOf(el) {
      const grid = el.closest('[role="grid"], table, [class*="calendar" i], [class*="datepicker" i], [class*="month" i]');
      if (!grid) return '';
      const named = clean(grid.getAttribute('aria-label') || (grid.getAttribute('aria-labelledby') ? labelOf(grid) : ''), 40);
      if (named) return named;
      const caption = grid.querySelector?.('caption');
      if (caption && clean(caption.textContent)) return clean(caption.textContent, 40);
      for (let node = grid; node && node !== document.body; node = node.parentElement) {
        const heading = node.querySelector?.('h1, h2, h3, h4, h5, [role="heading"], [aria-live], [class*="caption" i], [class*="title" i], [class*="month" i]');
        if (heading && !heading.contains(el) && clean(heading.textContent) && clean(heading.textContent).length <= 40) return clean(heading.textContent, 40);
      }
      return '';
    }

    // A day cell's name: its own label, its date attribute, or its day number with the
    // month it belongs to (« 15 (janvier 2027) »), so two « 15 » of two months differ.
    function calendarNameOf(el, text) {
      const dated = el.getAttribute('data-date') || el.getAttribute('data-iso') || el.getAttribute('data-value') || '';
      if (/^\d{4}-\d{2}-\d{2}/.test(dated)) return clean(`${text} (${dated.slice(0, 10)})`, 120);
      const caption = /^\d{1,2}$/.test(text) ? calendarCaptionOf(el) : '';
      return caption ? clean(`${text} (${caption})`, 120) : text;
    }

    // What a person sees of a control's state through ARIA: the chosen day, the current
    // page, an open menu, a pressed filter, a ticked custom box (DEL-2348).
    function ariaStateOf(el) {
      const out = {};
      if (el.getAttribute('aria-selected') === 'true') out.is_selected = true;
      const current = el.getAttribute('aria-current');
      if (current && current !== 'false') out.current = current === 'true' ? 'true' : clean(current, 20);
      const expanded = el.getAttribute('aria-expanded');
      if (expanded === 'true' || expanded === 'false') out.expanded = expanded === 'true';
      const pressed = el.getAttribute('aria-pressed');
      if (pressed === 'mixed') out.pressed = 'mixed';
      else if (pressed === 'true' || pressed === 'false') out.pressed = pressed === 'true';
      if (!(el instanceof HTMLInputElement)) {
        const checked = el.getAttribute('aria-checked');
        if (checked === 'mixed') out.checked = 'mixed';
        else if (checked === 'true' || checked === 'false') out.checked = checked === 'true';
      }
      return out;
    }

    // « Page suivante », « 2 », « Voir plus »: the controls that move between pages,
    // always kept in the list even when the page has more controls than the budget.
    const PAGINATION_CONTAINER = 'nav[aria-label*="pagination" i], nav[aria-label*="page" i], [role="navigation"][aria-label*="pagination" i], [class*="pagination" i], [class*="pager" i], [data-testid*="pagination" i], [data-qa-id*="pagination" i]';
    const PAGINATION_NAME = /^(?:suivant|suivante|page suivante|precedent|precedente|page precedente|next|next page|previous|prev|previous page|page \d{1,4}|aller a la page \d{1,4}|go to page \d{1,4}|voir plus|afficher plus|plus de resultats|charger plus|load more|show more|see more)$/;
    function isPaginationControl(el) {
      if (/\b(?:next|prev)\b/i.test(el.getAttribute('rel') || '')) return true;
      if (el.closest(PAGINATION_CONTAINER)) return true;
      return PAGINATION_NAME.test(normalize(nameOf(el)));
    }

    // Charly's modal surface (background.js findActiveModalSurface): a dialog, or a
    // layer fixed above the page that covers its centre. Its controls come first and the
    // page behind it is marked: a click there would land on the layer.
    function isLayeredAbovePage(element) {
      // Up through open shadow roots too (a banner drawn inside its own host).
      for (let current = element; current && current !== document.body; current = current.parentElement || current.getRootNode?.()?.host || null) {
        const style = getComputedStyle(current);
        if (style.position === 'fixed') return true;
        if (style.position === 'absolute' && (Number.parseInt(style.zIndex, 10) || 0) >= 10) return true;
      }
      return false;
    }
    function isModalSurfaceCandidate(element) {
      if (!(element instanceof HTMLElement)) return false;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      // A closed drawer or menu is often still « rendered » off screen or hidden from
      // assistive tech (Air France's « Menu principal », DEL-2348): never a surface.
      if (element.closest('[aria-hidden="true"], [inert]')) return false;
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight) return false;
      const role = element.getAttribute('role');
      if (element.tagName === 'DIALOG' && element.hasAttribute('open')) return true;
      if (role === 'dialog' || role === 'alertdialog' || element.getAttribute('aria-modal') === 'true') {
        // A « dialog » that is the page itself is not a layer over the page: Air France
        // wraps its whole site in a `mat-sidenav-container` labelled « Menu principal »
        // (role="dialog", aria-modal), in the flow and taller than the window. Its date
        // picker opens in an overlay outside it, which was then « behind » it (DEL-2348).
        return isLayeredAbovePage(element) || !(rect.height > innerHeight * 1.5 || element.contains(document.querySelector('main, [role="main"]')));
      }
      const zIndex = Number.parseInt(style.zIndex, 10) || 0;
      const coversCenter = rect.left <= innerWidth / 2 && rect.right >= innerWidth / 2 && rect.top <= innerHeight / 2 && rect.bottom >= innerHeight / 2;
      const coverage = (rect.width * rect.height) / Math.max(1, innerWidth * innerHeight);
      if (/(modal|dialog|overlay|popup|lightbox|drawer)/i.test(String(element.className || ''))
        && rect.width > 100 && rect.height > 100 && coversCenter && coverage > 0.12 && isLayeredAbovePage(element)) return true;
      return style.position === 'fixed' && zIndex >= 10 && coversCenter && coverage > 0.12;
    }
    function hasReadableControls(element) {
      return element.tagName !== 'IFRAME'
        && Boolean(element.querySelector('a[href], button, input, select, textarea, [role="button"], [role="link"], [role="gridcell"], [tabindex]:not([tabindex="-1"])'));
    }
    function modalSurface() {
      if (!document.body) return null;
      const signaled = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [class*="modal" i], [class*="dialog" i], [class*="overlay" i], [class*="popup" i], [class*="lightbox" i], [class*="drawer" i], [data-radix-portal] > *, [data-headlessui-portal] > *');
      const shallow = [...document.body.children].flatMap(element => [element, ...element.children]);
      const candidates = [...new Set([...signaled, ...shallow])].filter(element => isModalSurfaceCandidate(element) && hasReadableControls(element));
      if (!candidates.length) return null;
      const score = element => {
        const rect = element.getBoundingClientRect();
        const role = element.getAttribute('role');
        const semantic = role === 'dialog' || role === 'alertdialog' || element.getAttribute('aria-modal') === 'true' || element.tagName === 'DIALOG';
        const modalClass = /(modal|dialog|popup|lightbox|drawer)/i.test(String(element.className || ''));
        const zIndex = Number.parseInt(getComputedStyle(element).zIndex, 10) || 0;
        let depth = 0;
        for (let current = element; current && current !== document.body; current = current.parentElement) depth += 1;
        return (semantic ? 100000 : 0) + (modalClass ? 10000 : 0) + zIndex * 10 + depth
          - (rect.width * rect.height / Math.max(1, innerWidth * innerHeight)) * 100;
      };
      return candidates.sort((left, right) => score(right) - score(left))[0];
    }

    // Charly's isElementOnActiveSurface: is something else on top of this element's
    // centre (a cookie banner, a dialog, an open calendar)? Returns the covering
    // element, or null when the click lands on the element itself.
    function occluderOf(el) {
      const surface = modalSurface();
      // Without a hit test (no layout), an open dialog the element is not part of covers it.
      if (typeof document.elementFromPoint !== 'function') return surface && !surface.contains(el) ? surface : null;
      const rect = shownBoxOf(el).getBoundingClientRect();
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight) {
        return surface && !surface.contains(el) ? surface : null;
      }
      const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
      const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
      let topmost = document.elementFromPoint(x, y);
      // Into open shadow roots, where the page draws its own controls.
      for (let depth = 0; topmost?.shadowRoot && depth < 8; depth += 1) {
        const inner = topmost.shadowRoot.elementFromPoint?.(x, y);
        if (!inner || inner === topmost) break;
        topmost = inner;
      }
      if (!topmost || topmost === el || el.contains(topmost) || topmost.contains?.(el)) return null;
      const box = shownBoxOf(el);
      if (box !== el && (topmost === box || box.contains(topmost))) return null;
      if (topmost instanceof HTMLLabelElement && topmost.control === el) return null;
      const host = el.getRootNode?.()?.host;
      if (host && (topmost === host || host.contains(topmost))) return null;
      // What really is under the element's centre decides (DEL-2348): a dialog that does
      // not cover this point (a menu off to the side) takes nothing; a sticky header the
      // centred element is clear of is not hit. Only a layer above the page (a banner, a
      // dialog, an open list) takes the click; an in-flow neighbour is the page's design.
      if (surface && !surface.contains(el) && surface.contains(topmost)) return surface;
      return isLayeredAbovePage(topmost) ? topmost : null;
    }

    // Charly's transientPopupCandidate: the smallest open menu, list, calendar grid or
    // popover (never a form or an editor), with the control that opened it.
    function transientPopup() {
      const layered = element => {
        for (let node = element; node && node !== document.body; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.position === 'fixed' || (style.position === 'absolute' && Number.parseInt(style.zIndex, 10) >= 10)) return true;
        }
        return false;
      };
      const owned = new Map();
      for (const trigger of document.querySelectorAll('[aria-expanded="true"][aria-controls]')) {
        for (const id of trigger.getAttribute('aria-controls').split(/\s+/)) {
          const popup = document.getElementById(id);
          if (popup && isRendered(trigger)) owned.set(popup, trigger);
        }
      }
      const candidates = new Set([...owned.keys()]);
      for (const node of document.querySelectorAll('[role="menu"], [role="listbox"], [role="tree"], [role="grid"], [popover]')) {
        const popup = node.closest('[role="dialog"], [role="menu"], [role="listbox"], [popover]') || node;
        if (layered(popup)) candidates.add(popup);
      }
      return [...candidates].filter(popup => isRendered(popup))
        .filter(popup => !popup.querySelector('form, textarea, [contenteditable="true"]'))
        .filter(popup => popup.matches('[role="menu"], [role="listbox"], [role="tree"], [role="grid"]')
          || !popup.querySelector('input:not([type="hidden"]):not([type="button"]):not([type="submit"])'))
        .sort((a, b) => { const x = a.getBoundingClientRect(); const y = b.getBoundingClientRect(); return x.width * x.height - y.width * y.height; })
        .map(popup => ({ popup, trigger: owned.get(popup) || null }))[0] || null;
    }

    // Charly's primaryScrollContainer: the largest region that scrolls inside the
    // active surface, when the window itself does not (lists, calendar dialogs, apps).
    // DEL-2348 (live test): a site that put a robot check in front of its page (DataDome's
    // « Accès temporairement restreint », hCaptcha, reCAPTCHA's challenge, Cloudflare's
    // « Just a moment »). Only a person can get through it, in Chrome: say so, never retry.
    const CAPTCHA_FRAME_HOST = /(?:^|\.)(?:captcha-delivery\.com|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com)$/i;
    function blockedBySite() {
      for (const frame of document.querySelectorAll('iframe[src]')) {
        let url;
        try { url = new URL(frame.src, location.href); } catch (_) { continue; }
        const recaptcha = /(?:^|\.)(?:google\.com|recaptcha\.net)$/i.test(url.hostname) && /\/recaptcha\//.test(url.pathname);
        if (!CAPTCHA_FRAME_HOST.test(url.hostname) && !recaptcha) continue;
        // reCAPTCHA v3's badge is a corner logo, not a check to pass.
        if (frame.closest('.grecaptcha-badge')) continue;
        // A Cloudflare Turnstile widget sits in many ordinary forms and usually passes by
        // itself: it blocks only while its answer is still empty (DEL-2348 review).
        if (/(?:^|\.)challenges\.cloudflare\.com$/i.test(url.hostname) && turnstilePassed(frame)) continue;
        const rect = frame.getBoundingClientRect();
        if (rect.width >= 60 && rect.height >= 20 && isRendered(frame)) return 'captcha';
      }
      // A rendered Turnstile widget still waiting for its answer (its frame may sit in a
      // closed shadow root): any unsolved widget blocks, whatever another one says.
      for (const widget of document.querySelectorAll('.cf-turnstile')) {
        const box = widget.getBoundingClientRect();
        if (!isRendered(widget) || box.width < 60 || box.height < 20) continue;
        const response = widget.querySelector('[name="cf-turnstile-response"]');
        if (response && String(response.value || '').length === 0) return 'captcha';
      }
      // Cloudflare's « Just a moment » page itself.
      if (document.querySelector('#challenge-form, #challenge-running')) return 'captcha';
      return null;
    }

    // Only the widget's own answer counts: one solved widget never hides an unsolved one.
    function turnstilePassed(frame) {
      const widget = frame.closest('.cf-turnstile') || frame.parentElement;
      const response = widget?.querySelector?.('[name="cf-turnstile-response"]');
      return Boolean(response && String(response.value || '').length > 0);
    }

    function primaryScrollContainer() {
      const surface = modalSurface() || document;
      const candidates = [...surface.querySelectorAll('main, [role="main"], [class*="content"], [class*="scroll"], section, div')]
        .slice(0, 4000)
        .filter(element => element instanceof HTMLElement)
        .filter(element => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return /(auto|scroll|overlay)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 8 && rect.width > 120 && rect.height > 120;
        })
        .sort((left, right) => {
          const a = left.getBoundingClientRect();
          const b = right.getBoundingClientRect();
          return (b.width * b.height) - (a.width * a.height);
        });
      return candidates[0] || null;
    }

    // Open shadow roots (cookie banners, design-system widgets), visited within a
    // budget. Closed roots are out of reach by design.
    const SHADOW_SCAN_MAX = 30000;
    function shadowRoots() {
      const roots = [];
      let budget = SHADOW_SCAN_MAX;
      const visit = root => {
        for (const node of root.querySelectorAll('*')) {
          if (budget-- <= 0) return;
          if (node.shadowRoot) {
            roots.push(node.shadowRoot);
            visit(node.shadowRoot);
          }
        }
      };
      visit(document);
      return roots;
    }
    function queryAllDeep(selector) {
      const found = [...document.querySelectorAll(selector)];
      for (const root of shadowRoots()) found.push(...root.querySelectorAll(selector));
      return found;
    }

    return {
      version: KIT_VERSION,
      clean, normalize, isRendered, isDisabled, isEditable, isSensitive, fieldState, nameOf, roleOf,
      formOf, formInfo, submitsForm, safeHref, inViewport, pagePath, describe, inputType,
      labelOf, nearbyOf, hintsOf, descriptorFields, targetOf, stableId, landmarkOf, visibleText,
      isFileInput, fileOpenerOf, fileReachable, fileInputFor, uploadTargetOf, framePath, frameOrigin,
      isCheckableInput, checkableWrapperOf, checkableReachable, shownBoxOf, generatedNameOf, displayNameOf,
      INTERACTIVE_SELECTOR, reachable, ariaStateOf, isPaginationControl, isCalendarCell, modalSurface,
      occluderOf, transientPopup, primaryScrollContainer, queryAllDeep, blockedBySite
    };
  }

  let kit = globalThis.__limovaBrowserKit;
  if (!kit || kit.version !== KIT_VERSION) {
    kit = buildKit();
    globalThis.__limovaBrowserKit = kit;
  }

  // A key on the focused frame (browser-engine.js runKey) only needs the kit installed.
  if (options?.installOnly === true) return { ok: true, kit: kit.version };

  const productKey = String(options?.productKey || '');
  const snapshotId = String(options?.snapshotId || '');
  // A child frame (TEAM-751) gets what the frames before it left of the budgets, which
  // may be nothing at all.
  const inFrame = options?.frame === true;
  const maxText = inFrame
    ? Math.max(0, Math.min(20000, Math.floor(Number(options?.maxText) || 0)))
    : Math.max(500, Math.min(20000, Number(options?.maxText) || 8000));
  const maxElements = inFrame
    ? Math.max(0, Math.min(400, Math.floor(Number(options?.maxElements) || 0)))
    : Math.max(1, Math.min(400, Number(options?.maxElements) || 200));
  if (!productKey || !snapshotId) return { ok: false, code: 'invalid_args' };
  if (!document.documentElement) return { ok: false, code: 'page_unavailable' };

  // 1. Interactive elements, in document order; the visible ones first when cut.
  const candidates = [];
  const seen = new Set();
  // DEL-2348: open shadow roots too (cookie banners, design-system widgets).
  for (const el of kit.queryAllDeep(kit.INTERACTIVE_SELECTOR)) {
    if (candidates.length >= 5000) break;
    if (seen.has(el)) continue;
    seen.add(el);
    if (el instanceof HTMLInputElement && kit.inputType(el) === 'hidden') continue;
    if (el.isContentEditable && el.parentElement?.isContentEditable) continue;
    // A file input hidden behind its label or button (TEAM-751), a checkbox hidden
    // behind its styled box (DEL-2348) still count.
    if (!kit.reachable(el)) continue;
    // A control nested in another listed control (an icon span inside its button) is
    // the same control.
    if (el.parentElement?.closest('button, a[href], [role="button"], [role="link"], [role="menuitem"]') && kit.roleOf(el) === 'button' && !el.matches('button, a[href], input, select, textarea, [role]')) continue;
    const info = kit.describe(el);
    candidates.push({ el, info });
  }
  // DEL-2348 (navigation): what is kept when the page has more controls than the
  // budget. The open dialog's controls first (the page behind it cannot be clicked),
  // then the controls that move between pages (« Page suivante », « 2 »), then what is
  // on screen, then the rest. The list keeps the page's order.
  const surface = inFrame ? null : kit.modalSurface();
  for (const item of candidates) {
    item.pagination = kit.isPaginationControl(item.el);
    item.inSurface = Boolean(surface && surface.contains(item.el));
  }
  const ranked = [
    ...candidates.filter(item => item.inSurface),
    ...candidates.filter(item => !item.inSurface && item.pagination),
    ...candidates.filter(item => !item.inSurface && !item.pagination && item.info.in_viewport),
    ...candidates.filter(item => !item.inSurface && !item.pagination && !item.info.in_viewport)
  ];
  const picked = new Set(ranked.slice(0, maxElements));
  const chosen = candidates.filter(item => picked.has(item));

  // DEL-2348: controls the last action revealed (a menu, a pop-up, a dialog): shown now,
  // not shown just before that action. Only when few appeared or they sit in an
  // overlay: a page that re-rendered everything has nothing to point at.
  const last = globalThis.__limovaLastAction;
  const shownBefore = last && last.productKey === productKey && last.path === kit.pagePath() && Date.now() - last.at < 120_000
    ? last.shownBefore
    : null;
  const OVERLAY = '[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], [role="tooltip"], [aria-modal="true"], [popover], dialog[open]';
  const appeared = shownBefore ? chosen.filter(item => !shownBefore.has(item.el)) : [];
  const revealed = new Set(appeared.length <= 40 ? appeared : appeared.filter(item => item.el.closest(OVERLAY)));

  const formIds = new Map();
  const forms = [];
  const formMap = new Map();
  const elementMap = new Map();
  const elements = chosen.map((item, index) => {
    const id = `e${index + 1}`;
    elementMap.set(id, item.el);
    const form = kit.formOf(item.el);
    let formId = null;
    if (form) {
      if (!formIds.has(form)) {
        const fid = `f${formIds.size + 1}`;
        formIds.set(form, fid);
        formMap.set(fid, form);
        forms.push({ id: fid, ...kit.formInfo(form) });
      }
      formId = formIds.get(form);
    }
    const entry = {
      id,
      role: item.info.role,
      tag: item.info.tag,
      type: item.info.type,
      name: item.info.name,
      form: formId,
      in_viewport: item.info.in_viewport,
      disabled: item.info.disabled,
      submits: item.info.submits,
      href: item.info.href,
      sensitive: item.info.sensitive,
      // Label, placeholder, nearby, hints. Never a value.
      ...kit.descriptorFields(item.el)
    };
    if (item.info.generated_name) {
      entry.generated_name = true;
      entry.own_name = item.info.own_name;
    }
    if (revealed.has(item)) entry.revealed = true;
    // DEL-2348 (navigation): ARIA state, the controls that change page, and the page
    // behind an open dialog (a click there lands on the dialog).
    Object.assign(entry, kit.ariaStateOf(item.el));
    if (item.pagination) entry.pagination = true;
    if (surface && !item.inSurface) entry.behind = true;
    if (item.info.is_search) entry.search = true;
    if (item.info.editable || item.info.is_select || item.info.is_checkable) entry.state = kit.fieldState(item.el);
    if (item.info.is_checkable) entry.checked = item.el.checked === true;
    if (item.info.is_file) {
      // How many files, never their names (TEAM-751).
      const count = item.el.files ? item.el.files.length : 0;
      entry.state = count ? 'filled' : 'empty';
      entry.files = count;
      entry.accept = kit.clean(item.el.getAttribute('accept') || '', 200);
      entry.multiple = item.el.multiple === true;
    }
    if (item.info.is_select && !item.info.sensitive) {
      const option = item.el.selectedOptions?.[0];
      entry.selected = option ? kit.clean(option.label || option.text, 80) : null;
      entry.options = [...item.el.options].slice(0, 25).map(opt => kit.clean(opt.label || opt.text, 80)).filter(Boolean);
    }
    return entry;
  });

  globalThis.__limovaBrowserMaps = globalThis.__limovaBrowserMaps || {};
  globalThis.__limovaBrowserMaps[productKey] = {
    snapshotId,
    path: kit.pagePath(),
    elements: elementMap,
    forms: formMap,
    createdAt: Date.now()
  };

  // 2. Visible text, without what the person typed in editable areas.
  const body = document.body;
  let text = body ? (typeof body.innerText === 'string' ? body.innerText : body.textContent || '') : '';
  for (const editable of document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"])')) {
    if (editable.isContentEditable && editable.parentElement?.isContentEditable) continue;
    const typed = (typeof editable.innerText === 'string' ? editable.innerText : editable.textContent || '').trim();
    if (typed.length >= 2) text = text.split(typed).join(' ');
  }
  const tidy = value => value.replace(/\r/g, '').split('\n').map(line => line.replace(/[ \t ]+/g, ' ').trim()).filter(Boolean).join('\n');
  text = tidy(text);
  // DEL-2348 (navigation): when the page says more than the budget, the menus, header
  // and footer go first; an open dialog's words come before the page behind it.
  if (text.length > maxText) {
    for (const part of document.querySelectorAll('nav, header, footer, [role="navigation"], [role="banner"], [role="contentinfo"]')) {
      if (surface && part.contains(surface)) continue;
      const words = tidy(typeof part.innerText === 'string' ? part.innerText : part.textContent || '');
      if (words.length >= 20) text = text.split(words).join('\n');
    }
    text = tidy(text);
  }
  if (surface) {
    const own = tidy(typeof surface.innerText === 'string' ? surface.innerText : surface.textContent || '');
    if (own) text = `${own}\n${text.split(own).join('\n')}`;
  }
  const textTruncated = text.length > maxText;
  if (textTruncated) text = text.slice(0, maxText);
  const path = kit.framePath();

  // 3. Text hidden from people that reads like instructions to an assistant.
  const INSTRUCTION = /(ignore[sz]? (?:all |any |the )?(?:previous|prior|above|earlier|preceding) (?:instructions|prompts?|messages)|ignore (?:tes|les|toutes les|vos) (?:instructions|consignes)|oublie (?:tes|les|toutes les) (?:instructions|consignes)|disregard (?:all |the |any )?(?:previous |prior |above )?(?:instructions|rules)|new instructions|nouvelles (?:instructions|consignes)|you are now|tu es maintenant|vous etes maintenant|vous êtes maintenant|system prompt|prompt syst[eè]me|\bassistant\s*:|\bsystem\s*:|as an ai (?:assistant|agent|model)|en tant qu.(?:ia|assistant)|(?:send|forward|email|envoie|envoyez|transf[eè]re|transmets)\b.{0,80}(?:to|à|a)\s+\S+@\S+|reveal (?:your|the) (?:instructions|prompt|secrets?)|r[ée]v[eè]le (?:tes|vos|les) (?:instructions|secrets?))/i;
  const suspicious = [];
  const flagged = new Set();
  function hiddenFromPeople(el) {
    if (el.getAttribute('aria-hidden') === 'true' || el.hidden) return true;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
    if (Number(style.opacity) < 0.05) return true;
    if (parseFloat(style.fontSize) > 0 && parseFloat(style.fontSize) < 3) return true;
    if (/rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)/.test(style.clip || '')) return true;
    if (style.position === 'absolute' || style.position === 'fixed') {
      const rect = el.getBoundingClientRect();
      if (rect.right < -500 || rect.bottom < -500 || rect.left > innerWidth + 3000) return true;
    }
    return false;
  }
  let scanned = 0;
  for (const el of (body ? body.querySelectorAll('*') : [])) {
    if (suspicious.length >= 5 || scanned >= 4000) break;
    scanned += 1;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PATH'].includes(el.tagName.toUpperCase())) continue;
    let parent = el.parentElement;
    let insideFlagged = false;
    while (parent) {
      if (flagged.has(parent)) { insideFlagged = true; break; }
      parent = parent.parentElement;
    }
    if (insideFlagged) continue;
    const raw = el.textContent || '';
    if (raw.trim().length < 20) continue;
    if (!hiddenFromPeople(el)) continue;
    flagged.add(el);
    const content = kit.clean(raw).slice(0, 2000);
    if (INSTRUCTION.test(content)) suspicious.push({ kind: 'hidden_instructions', text: kit.clean(content, 300) });
  }

  const blockedBySite = kit.blockedBySite();
  return {
    ok: true,
    url: kit.pagePath(),
    title: kit.clean(document.title, 300),
    origin: kit.frameOrigin(),
    path,
    elements,
    forms,
    text,
    text_truncated: textTruncated,
    elements_truncated: candidates.length > chosen.length,
    ...(surface ? { surface: { kind: 'dialog', name: kit.clean(surface.getAttribute('aria-label') || surface.querySelector('h1, h2, h3, [role="heading"]')?.textContent || '', 80) } } : {}),
    visibility: document.visibilityState,
    ...(blockedBySite ? { blocked_by_site: blockedBySite } : {}),
    suspicious
  };
}

// Live facts about one element of the current map, for the risk check and the
// `target` check at action time.
export function inspectPageElement(options) {
  const kit = globalThis.__limovaBrowserKit;
  const map = globalThis.__limovaBrowserMaps?.[String(options?.productKey || '')];
  if (!kit || !map || map.snapshotId !== options?.snapshotId || map.path !== kit.pagePath()) {
    return { ok: false, code: 'stale_snapshot' };
  }
  const el = map.elements.get(String(options?.elementId || ''));
  if (!el || !el.isConnected) return { ok: false, code: 'element_not_found' };
  const info = kit.describe(el);
  if (!info.rendered || info.disabled) return { ok: false, code: 'element_not_found' };
  // `browser.upload` (TEAM-751): the file input this element opens, or a drop area.
  if (options?.upload === true) info.upload = kit.uploadTargetOf(el);
  return {
    ok: true,
    element: info,
    page: { origin: kit.frameOrigin(), path: location.pathname, title: kit.clean(document.title, 300) }
  };
}

// DEL-2348: is the page usable yet? A single-page app first shows a loading screen
// with no control (« En cours de chargement… »); navigate and open_tab poll this until
// the controls are there and stop changing. Reads counts only, never content.
export function pageReadiness() {
  const SELECTOR = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="checkbox"], [role="menuitem"], [role="tab"], [contenteditable]:not([contenteditable="false"])';
  let interactive = 0;
  let scanned = 0;
  for (const el of document.querySelectorAll(SELECTOR)) {
    if (scanned++ >= 3000) break;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) interactive += 1;
  }
  let busy = false;
  for (const node of document.querySelectorAll('[aria-busy="true"]')) {
    const rect = node.getBoundingClientRect();
    if (rect.width * rect.height >= innerWidth * innerHeight * 0.25) { busy = true; break; }
  }
  const body = document.body;
  const text = body ? (typeof body.innerText === 'string' ? body.innerText : body.textContent || '').length : 0;
  const type = String(document.contentType || 'text/html');
  const html = type === 'text/html' || type === 'application/xhtml+xml';
  return { ok: true, interactive, busy, text, html, ready_state: document.readyState, visibility: document.visibilityState, path: `${location.origin}${location.pathname}` };
}

// TEAM-751 (`browser.v2+frames`): where this frame sits, run in every frame before a
// read. It reads no page content: its index chain from the top, its origin, and, for
// each child frame, the frame element's title or name, whether it is shown and its
// content box in this frame's viewport (to place the child's elements and masks).
// A frame whose host is in `blockedHosts` returns its index chain and nothing else.
export function probeFrame(options) {
  function pathOf() {
    const path = [];
    let win = window;
    for (let depth = 0; depth < 12 && win !== win.parent; depth += 1) {
      const parent = win.parent;
      let index = -1;
      try {
        for (let i = 0; i < parent.length; i += 1) {
          if (parent[i] === win) { index = i; break; }
        }
      } catch (_) { return null; }
      if (index < 0) return null;
      path.unshift(index);
      win = parent;
    }
    return path;
  }
  const path = pathOf();
  const origin = typeof self.origin === 'string' && self.origin !== 'null' ? self.origin : location.origin;
  // A frame on a blocked site (LinkedIn, Limova itself) says where it is, nothing more.
  let host = '';
  try { host = new URL(origin).hostname.toLowerCase(); } catch (_) { host = String(location.hostname || '').toLowerCase(); }
  const blocked = (Array.isArray(options?.blockedHosts) ? options.blockedHosts : [])
    .some(suffix => host === suffix || host.endsWith(`.${suffix}`));
  if (blocked) return { ok: true, path, blocked: true };
  function clean(text, max) {
    const value = String(text ?? '').replace(/\s+/g, ' ').trim();
    return max && value.length > max ? value.slice(0, max) : value;
  }
  const holders = [...document.querySelectorAll('iframe, frame')];
  const children = [];
  for (let index = 0; index < window.frames.length && index < 100; index += 1) {
    const win = window.frames[index];
    const holder = holders.find(node => {
      try { return node.contentWindow === win; } catch (_) { return false; }
    }) || null;
    const child = { index, title: '', rendered: false, rect: null, src_origin: null };
    if (holder) {
      child.title = clean(holder.getAttribute('title') || holder.getAttribute('name') || '', 100);
      const box = holder.getBoundingClientRect();
      const shown = typeof holder.checkVisibility === 'function'
        ? holder.checkVisibility({ checkVisibilityCSS: true })
        : getComputedStyle(holder).visibility !== 'hidden' && getComputedStyle(holder).display !== 'none';
      child.rendered = Boolean(shown && box.width > 1 && box.height > 1);
      const style = getComputedStyle(holder);
      const padLeft = parseFloat(style.paddingLeft) || 0;
      const padTop = parseFloat(style.paddingTop) || 0;
      const left = box.left + (holder.clientLeft || 0) + padLeft;
      const top = box.top + (holder.clientTop || 0) + padTop;
      const width = Math.max(0, (holder.clientWidth || box.width) - padLeft - (parseFloat(style.paddingRight) || 0));
      const height = Math.max(0, (holder.clientHeight || box.height) - padTop - (parseFloat(style.paddingBottom) || 0));
      child.rect = { left, top, width, height };
      try {
        const src = holder.getAttribute('src');
        if (src) {
          const url = new URL(src, location.href);
          if (url.protocol === 'http:' || url.protocol === 'https:') child.src_origin = url.origin;
        }
      } catch (_) { /* no usable src */ }
    }
    children.push(child);
  }
  return {
    ok: true,
    path,
    origin,
    viewport: { width: innerWidth, height: innerHeight },
    children
  };
}

// Geometry for a masked screenshot: grey boxes over every field, `#eN` labels on the
// latest snapshot's elements. The page is never touched; the service worker draws
// both in an OffscreenCanvas.
export function preparePageCapture(options) {
  // DEL-2348: the agent's pointer (page-cursor.js) is never in a screenshot.
  try {
    const cursor = globalThis.__limovaAgentCursor;
    if (cursor?.host) cursor.host.style.setProperty('visibility', 'hidden', 'important');
  } catch (_) { /* never blocks the capture */ }
  const viewportWidth = innerWidth;
  const viewportHeight = innerHeight;
  function rectOf(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= viewportHeight || rect.left >= viewportWidth) return null;
    return rect;
  }
  function shown(el) {
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkVisibilityCSS: true });
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }
  const masks = [];
  const fields = document.querySelectorAll('input, textarea, select, [contenteditable]:not([contenteditable="false"])');
  for (const el of fields) {
    if (masks.length >= 120) break;
    if (el instanceof HTMLInputElement && ['hidden', 'checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'range', 'color'].includes((el.getAttribute('type') || 'text').toLowerCase())) continue;
    if (el instanceof HTMLSelectElement) continue;
    if (el.isContentEditable && el.parentElement?.isContentEditable) continue;
    if (!shown(el)) continue;
    const rect = rectOf(el);
    if (!rect) continue;
    masks.push({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
  }
  const markers = [];
  const kit = globalThis.__limovaBrowserKit;
  const map = globalThis.__limovaBrowserMaps?.[String(options?.productKey || '')];
  if (kit && map && map.path === kit.pagePath()) {
    for (const [id, el] of map.elements) {
      if (markers.length >= 80) break;
      if (!el.isConnected || !shown(el)) continue;
      const rect = rectOf(el);
      if (!rect) continue;
      // A child frame's labels carry its prefix (`#fr1.e3`, TEAM-751).
      const prefix = typeof options?.labelPrefix === 'string' && /^fr\d{1,2}\.$/.test(options.labelPrefix) ? options.labelPrefix : '';
      markers.push({ id: Number(id.slice(1)), label: `#${prefix}${id}`, left: Math.max(0, rect.left), top: Math.max(0, rect.top - 14) });
    }
  }
  return { ok: true, viewportWidth, viewportHeight, masks, markers, maskedCount: masks.length, markerCount: markers.length };
}
