(() => {
  const DRIVER_STATUS_TOKEN_STORAGE_KEY = 'masarx_driver_status_token_v1';

  const cfg = window.MASARX_LANDING;
  if (!cfg || !cfg.i18n) return;

  const root = document.documentElement;
  root.classList.add('js');
  const i18n = cfg.i18n;
  const runtime = window.MASARX_RUNTIME || {};

  function resolveRuntimeDurationMs(value, policy) {
    const fallback = Number(policy?.default);
    const min = Number(policy?.min);
    const max = Number(policy?.max);
    if (![fallback, min, max].every(Number.isFinite) || min <= 0 || min > fallback || fallback > max) {
      throw new Error('invalid_landing_runtime_duration_policy');
    }
    const requested = value == null || String(value).trim() === '' ? fallback : Number(value);
    const normalized = Number.isFinite(requested) ? Math.round(requested) : fallback;
    return Math.max(min, Math.min(max, normalized));
  }

  const PUBLIC_REQUEST_TIMEOUT_MS = resolveRuntimeDurationMs(
    runtime.publicRequestTimeoutMs,
    cfg.runtimePolicy?.publicRequestTimeoutMs
  );

  function navigateTo(href) {
    invalidateTrackingRequests();
    if (typeof runtime.navigate === 'function') {
      runtime.navigate(href);
      return;
    }
    window.location.assign(href);
  }

  function replaceTo(href) {
    if (typeof runtime.replace === 'function') {
      runtime.replace(href);
      return;
    }
    window.location.replace(href);
  }

  const query = new URLSearchParams(window.location.search);
  const reducedMotionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  // "on" or "off" is an explicit choice (the motion control or ?motion=);
  // no stored value means follow the OS reduced-motion setting.
  const MOTION_STORAGE_KEY = 'masarx-motion';
  // Older builds stored every resolved state here, so it never meant a choice.
  const LEGACY_MOTION_STORAGE_KEY = 'masarx_motion';
  // Same key and values as packages/ui/src/theme.tsx: "light" or "dark" is an
  // explicit choice; no stored value means follow the OS (system mode).
  const THEME_STORAGE_KEY = 'masarx-ui-theme';
  const LEGACY_THEME_STORAGE_KEY = 'masarx_theme';
  const colorSchemeQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const knownMotions = new Set(['on', 'off']);
  const knownThemes = new Set(['light', 'dark']);
  const knownLangs = new Set(['en', 'ar']);

  function normalizeBasePath(value) {
    const raw = String(value || '').trim();
    if (!raw || raw === '/') return '/';
    const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
    return withLeading.replace(/\/+$/g, '');
  }

  function resolveSiteBasePath() {
    const runtimeSiteUrl = typeof runtime.siteUrl === 'string' ? runtime.siteUrl.trim() : '';
    if (!runtimeSiteUrl) return '/';
    try {
      return normalizeBasePath(new URL(runtimeSiteUrl).pathname || '/');
    } catch {
      return '/';
    }
  }

  const siteBasePath = resolveSiteBasePath();

  function buildLangPath(lang) {
    const base = siteBasePath === '/' ? '' : siteBasePath;
    if (lang === 'ar') return `${base}/ar/`;
    return base ? `${base}/` : '/';
  }

  function getPathSubpath() {
    const pathname = window.location.pathname || '/';
    const base = siteBasePath === '/' ? '' : siteBasePath;
    let next = pathname;

    if (base && next.startsWith(base)) {
      next = next.slice(base.length) || '/';
    }

    if (!next.startsWith('/')) next = `/${next}`;
    if (next === '/ar') return '';
    if (next.startsWith('/ar/')) next = next.slice(3) || '/';
    if (next === '/') return '';
    return next.replace(/^\/+|\/+$/g, '');
  }

  function buildTrackHref(lang) {
    const base = siteBasePath === '/' ? '' : siteBasePath;
    const prefix = knownLangs.has(lang) && lang === 'ar' ? `${base}/ar` : base;
    return `${prefix || ''}/track/`.replace(/\/{2,}/g, '/');
  }

  function buildHomeHref(lang) {
    return buildLangPath(lang);
  }

  function getPathLang() {
    const pathname = normalizeBasePath(window.location.pathname || '/');
    const arPath = normalizeBasePath(buildLangPath('ar'));
    if (pathname === arPath || pathname.startsWith(`${arPath}/`)) return 'ar';
    return 'en';
  }

  function buildLangHref(lang) {
    const next = knownLangs.has(lang) ? lang : 'en';
    const url = new URL(window.location.href);
    const subpath = getPathSubpath();
    url.searchParams.delete('lang');
    if (!subpath) {
      url.pathname = buildLangPath(next);
    } else {
      const prefix = buildLangPath(next).replace(/\/+$/g, '');
      url.pathname = `${prefix}/${subpath}/`.replace(/\/{2,}/g, '/');
    }
    return `${url.pathname}${url.search}${url.hash}`;
  }

  const requestedLang = query.get('lang');
  const requestedKnownLang = requestedLang && knownLangs.has(requestedLang) ? requestedLang : '';
  const pathLang = getPathLang();
  if (requestedKnownLang && requestedKnownLang !== pathLang) {
    replaceTo(buildLangHref(requestedKnownLang));
    return;
  }

  function resolveLocalizedContentPath(pathname, lang) {
    const normalizedPath = normalizeBasePath(pathname || '/');
    const localizedBase = normalizeBasePath(buildLangPath(lang));

    if (localizedBase === '/') return normalizedPath || '/';
    if (normalizedPath === localizedBase) return '/';
    if (normalizedPath.startsWith(`${localizedBase}/`)) {
      return normalizeBasePath(normalizedPath.slice(localizedBase.length) || '/');
    }
    return normalizedPath;
  }

  function decodePathSegment(value) {
    try {
      return decodeURIComponent(String(value || '').trim());
    } catch {
      return String(value || '').trim();
    }
  }

  function resolveDriverRoute() {
    const relativePath = resolveLocalizedContentPath(window.location.pathname || '/', pathLang);
    const queryToken = String(query.get('token') || '').trim();

    if (relativePath === '/drivers' || relativePath === '/drivers/apply') {
      return { mode: 'apply', token: queryToken };
    }

    if (relativePath === '/drivers/status') {
      return { mode: 'status', token: queryToken };
    }

    if (relativePath.startsWith('/drivers/status/')) {
      return {
        mode: 'status',
        token: decodePathSegment(relativePath.slice('/drivers/status/'.length)) || queryToken,
      };
    }

    return { mode: 'default', token: queryToken };
  }

  const driverRoute = resolveDriverRoute();

  const langToggle = document.querySelector('[data-lang-toggle]');
  const themeToggle = document.querySelector('[data-theme-toggle]');
  const motionToggle = document.querySelector('[data-motion-toggle]');
  const heroSection = document.querySelector('.hero');
  const tiltEls = [...document.querySelectorAll('[data-tilt]')];
  const navToggle = document.querySelector('.nav-toggle');
  const navEl = document.querySelector('#nav-primary');
  const navLinks = [...document.querySelectorAll('.nav a[href^="#"]')];
  const runtimeHrefEls = [...document.querySelectorAll('[data-runtime-href]')];
  const trackHrefEls = [...document.querySelectorAll('[data-track-href]')];
  const homeHrefEls = [...document.querySelectorAll('[data-home-href]')];
  const contactForm = document.querySelector('[data-contact-form]');
  const contactStatus = document.querySelector('[data-contact-status]');
  const tenantSignupStatus = document.querySelector('[data-tenant-signup-status]');
  const tenantSignupBtn = contactForm?.querySelector('[data-tenant-signup-submit]');
  const turnstileHost = document.querySelector('[data-turnstile]');
  const contactSubmitBtn = contactForm ? contactForm.querySelector('button[type="submit"]') : null;
  const driverForm = document.querySelector('[data-driver-form]');
  const driverStatus = document.querySelector('[data-driver-status]');
  const driverTurnstileHost = document.querySelector('[data-driver-turnstile]');
  const driverSubmitBtn = driverForm ? driverForm.querySelector('button[type="submit"]') : null;
  const driverStatusForm = document.querySelector('[data-driver-status-form]');
  const driverStatusLookup = document.querySelector('[data-driver-status-lookup]');
  const driverReviewNote = document.querySelector('[data-driver-review-note]');
  const driverStatusTokenNote = document.querySelector('[data-driver-status-token-note]');
  const driverStatusSubmitBtn = driverStatusForm ? driverStatusForm.querySelector('button[type="submit"]') : null;
  const trackingPage = document.querySelector('[data-public-tracking-page]');
  const lookupStage = document.querySelector('[data-track-stage="lookup"]');
  const verifyStage = document.querySelector('[data-track-stage="verify"]');
  const resultsStage = document.querySelector('[data-track-stage="results"]');
  const trackLookupForm = document.querySelector('[data-track-lookup-form]');
  const trackVerifyForm = document.querySelector('[data-track-verify-form]');
  const trackRescheduleForm = document.querySelector('[data-track-reschedule-form]');
  const trackLocationForm = document.querySelector('[data-track-location-form]');
  const trackLookupSubmitBtn = trackLookupForm ? trackLookupForm.querySelector('button[type="submit"]') : null;
  const trackVerifySubmitBtn = trackVerifyForm ? trackVerifyForm.querySelector('button[type="submit"]') : null;
  const trackLookupStatus = document.querySelector('[data-track-lookup-status]');
  const trackVerifyStatus = document.querySelector('[data-track-verify-status]');
  const trackRescheduleStatus = document.querySelector('[data-track-reschedule-status]');
  const trackLocationStatus = document.querySelector('[data-track-location-status]');
  const trackBackBtn = document.querySelector('[data-track-back]');
  const trackResetEls = [...document.querySelectorAll('[data-track-reset]')];
  const trackRequestsLinks = [...document.querySelectorAll('[data-track-requests-link]')];
  const trackDateSelect = document.querySelector('[data-track-date-select]');
  const trackRescheduleSubmitBtn = trackRescheduleForm ? trackRescheduleForm.querySelector('button[type="submit"]') : null;
  const trackLocationSubmitBtn = trackLocationForm ? trackLocationForm.querySelector('button[type="submit"]') : null;
  const trackTimeline = document.querySelector('[data-track-timeline]');
  const trackShipmentReference = document.querySelector('[data-track-shipment-reference]');
  const trackShipmentTracking = document.querySelector('[data-track-shipment-tracking]');
  const trackShipmentClientRef = document.querySelector('[data-track-shipment-client-ref]');
  const trackShipmentCarrierRef = document.querySelector('[data-track-shipment-carrier-ref]');
  const trackShipmentStatus = document.querySelector('[data-track-shipment-status]');
  const trackShipmentService = document.querySelector('[data-track-shipment-service]');
  const trackShipmentPromise = document.querySelector('[data-track-shipment-promise]');
  const trackShipmentCreated = document.querySelector('[data-track-shipment-created]');
  const trackRecipientName = document.querySelector('[data-track-recipient-name]');
  const trackRecipientPhone = document.querySelector('[data-track-recipient-phone]');
  const trackRecipientEmail = document.querySelector('[data-track-recipient-email]');
  const trackAddressCity = document.querySelector('[data-track-address-city]');
  const trackAddressDistrict = document.querySelector('[data-track-address-district]');
  const trackAddressShort = document.querySelector('[data-track-address-short]');
  const trackRequestBanner = document.querySelector('[data-track-request-banner]');
  const trackRequestBannerBadge = document.querySelector('[data-track-request-banner-badge]');
  const trackRequestBannerText = document.querySelector('[data-track-request-banner-text]');
  const trackRequestBannerCase = document.querySelector('[data-track-request-banner-case]');
  const trackCourierCard = document.querySelector('[data-track-courier]');
  const trackCourierLock = document.querySelector('[data-track-courier-lock]');
  const trackCourierFacts = document.querySelector('[data-track-courier-facts]');
  const trackCourierEta = document.querySelector('[data-track-courier-eta]');
  const trackCourierStops = document.querySelector('[data-track-courier-stops]');
  const trackCourierUpdated = document.querySelector('[data-track-courier-updated]');
  const trackCourierMapWrap = document.querySelector('[data-track-courier-map-wrap]');
  const trackCourierMapFrame = document.querySelector('[data-track-courier-map-frame]');
  const trackCourierMap = document.querySelector('[data-track-courier-map]');
  const trackCourierAttrib = document.querySelector('[data-track-courier-attrib]');
  const trackCourierNotice = document.querySelector('[data-track-courier-notice]');
  const trackCourierNoticeTitle = document.querySelector('[data-track-courier-notice-title]');
  const trackCourierNoticeText = document.querySelector('[data-track-courier-notice-text]');
  const trackCourierRetry = document.querySelector('[data-track-courier-retry]');
  const trackCourierReverify = document.querySelector('[data-track-courier-reverify]');
  const trackCourierMeta = document.querySelector('[data-track-courier-meta]');
  const trackCourierMetaText = document.querySelector('[data-track-courier-meta-text]');
  const trackCourierStatus = document.querySelector('[data-track-courier-status]');
  const trackCourierStatusText = document.querySelector('[data-track-courier-status-text]');
  const trackCourierPrivacy = document.querySelector('[data-track-courier-privacy]');
  const trackCourierFormStatus = document.querySelector('[data-track-courier-form-status]');
  const trackProofCard = document.querySelector('[data-track-proof]');
  const trackProofLock = document.querySelector('[data-track-proof-lock]');
  const trackProofGrid = document.querySelector('[data-track-proof-grid]');
  const trackProofNotice = document.querySelector('[data-track-proof-notice]');
  const trackProofNoticeTitle = document.querySelector('[data-track-proof-notice-title]');
  const trackProofNoticeText = document.querySelector('[data-track-proof-notice-text]');
  const trackProofMeta = document.querySelector('[data-track-proof-meta]');
  const trackProofPartial = document.querySelector('[data-track-proof-partial]');
  const trackProofStatus = document.querySelector('[data-track-proof-status]');
  const trackProofReload = document.querySelector('[data-track-proof-reload]');
  const trackProofReverify = document.querySelector('[data-track-proof-reverify]');
  const trackProofPlain = document.querySelector('[data-track-proof-plain]');
  const trackProofOverlay = document.querySelector('[data-track-proof-overlay]');
  const trackProofClose = document.querySelector('[data-track-proof-close]');
  const trackProofNext = document.querySelector('[data-track-proof-next]');
  const trackProofDialogTitle = document.querySelector('[data-track-proof-dialog-title]');
  const trackProofDialogCopy = document.querySelector('[data-track-proof-dialog-copy]');
  const trackProofDialogTile = document.querySelector('[data-track-proof-dialog-tile]');
  const trackProofDialogImage = document.querySelector('[data-track-proof-dialog-image]');
  const trackProofDialogMeta = document.querySelector('[data-track-proof-dialog-meta]');
  const trackOption = document.querySelector('[data-track-option]');
  const trackOptionLoading = document.querySelector('[data-track-option-loading]');
  const trackOptionNotice = document.querySelector('[data-track-option-notice]');
  const trackOptionNoticeTitle = document.querySelector('[data-track-option-notice-title]');
  const trackOptionNoticeText = document.querySelector('[data-track-option-notice-text]');
  const trackOptionForm = document.querySelector('[data-track-option-form]');
  const trackOptionChoices = document.querySelector('[data-track-option-choices]');
  const trackOptionBranch = document.querySelector('[data-track-option-branch]');
  const trackOptionBranchSelect = document.querySelector('[data-track-option-branch-select]');
  const trackOptionBranchDetail = document.querySelector('[data-track-option-branch-detail]');
  const trackOptionPlace = document.querySelector('[data-track-option-place]');
  const trackOptionPlaces = document.querySelector('[data-track-option-places]');
  const trackOptionOther = document.querySelector('[data-track-option-other]');
  const trackOptionInstruction = document.querySelector('[data-track-option-instruction]');
  const trackOptionCounter = document.querySelector('[data-track-option-counter]');
  const trackOptionConsent = document.querySelector('[data-track-option-consent]');
  const trackOptionConsentText = document.querySelector('[data-track-option-consent-text]');
  const trackOptionSubmit = document.querySelector('[data-track-option-submit]');
  const trackOptionStatus = document.querySelector('[data-track-option-status]');
  const trackFeedback = document.querySelector('[data-track-feedback]');
  const trackFeedbackTitle = document.querySelector('[data-track-feedback-title]');
  const trackFeedbackBody = document.querySelector('[data-track-feedback-body]');
  const trackFeedbackForm = document.querySelector('[data-track-feedback-form]');
  const trackFeedbackStars = document.querySelector('[data-track-feedback-stars]');
  const trackFeedbackChoice = document.querySelector('[data-track-feedback-choice]');
  const trackFeedbackComment = document.querySelector('[data-track-feedback-comment]');
  const trackFeedbackCounter = document.querySelector('[data-track-feedback-counter]');
  const trackFeedbackSubmit = document.querySelector('[data-track-feedback-submit]');
  const trackFeedbackDone = document.querySelector('[data-track-feedback-done]');
  const trackFeedbackDoneGlyphs = document.querySelector('[data-track-feedback-done-glyphs]');
  const trackFeedbackDoneRating = document.querySelector('[data-track-feedback-done-rating]');
  const trackFeedbackDoneCommentRow = document.querySelector('[data-track-feedback-done-comment-row]');
  const trackFeedbackDoneComment = document.querySelector('[data-track-feedback-done-comment]');
  const trackFeedbackDoneTimeRow = document.querySelector('[data-track-feedback-done-time-row]');
  const trackFeedbackDoneTime = document.querySelector('[data-track-feedback-done-time]');
  const trackFeedbackNotice = document.querySelector('[data-track-feedback-notice]');
  const trackFeedbackNoticeTitle = document.querySelector('[data-track-feedback-notice-title]');
  const trackFeedbackNoticeText = document.querySelector('[data-track-feedback-notice-text]');
  const trackFeedbackStatus = document.querySelector('[data-track-feedback-status]');
  const trackContact = document.querySelector('[data-track-contact]');
  const trackContactForm = document.querySelector('[data-track-contact-form]');
  const trackContactTargets = [...document.querySelectorAll('[data-track-contact-target]')];
  const trackContactSupportHint = document.querySelector('[data-track-contact-support-hint]');
  const trackContactCourierHint = document.querySelector('[data-track-contact-courier-hint]');
  const trackContactSubjectField = document.querySelector('[data-track-contact-subject-field]');
  const trackContactSubject = document.querySelector('[data-track-contact-subject]');
  const trackContactMessage = document.querySelector('[data-track-contact-message]');
  const trackContactCounter = document.querySelector('[data-track-contact-counter]');
  const trackContactSubmit = document.querySelector('[data-track-contact-submit]');
  const trackContactNotice = document.querySelector('[data-track-contact-notice]');
  const trackContactNoticeTitle = document.querySelector('[data-track-contact-notice-title]');
  const trackContactNoticeText = document.querySelector('[data-track-contact-notice-text]');
  const trackContactStatus = document.querySelector('[data-track-contact-status]');
  const trackMapPicker = document.querySelector('[data-track-map-picker]');
  const trackMapDialogPicker = document.querySelector('[data-track-map-picker-expanded]');
  const trackMapValue = document.querySelector('[data-track-map-value]');
  const trackMapStatus = document.querySelector('[data-track-map-status]');
  const trackMapOverlay = document.querySelector('[data-track-map-overlay]');
  const trackMapExpandEls = [...document.querySelectorAll('[data-track-map-expand]')];
  const trackMapConfirmEls = [...document.querySelectorAll('[data-track-map-confirm]')];
  const trackMapCenterEls = [...document.querySelectorAll('[data-track-map-center]')];
  const trackMapLocateEls = [...document.querySelectorAll('[data-track-map-locate]')];
  const trackMapClearEls = [...document.querySelectorAll('[data-track-map-clear]')];
  const trackMapCloseEls = [...document.querySelectorAll('[data-track-map-close]')];

  const intakeForms = {
    tenant: { form: contactForm, status: tenantSignupStatus, submitBtn: tenantSignupBtn },
    contact: {
      form: contactForm,
      status: contactStatus,
      turnstileHost: contactForm ? turnstileHost : null,
      submitBtn: contactSubmitBtn,
    },
    driver: {
      form: driverForm,
      status: driverStatus,
      turnstileHost: driverTurnstileHost,
      submitBtn: driverSubmitBtn,
    },
  };

  const turnstileConfigs = {
    contact: {
      turnstileHost: contactForm ? turnstileHost : null,
    },
    driver: {
      turnstileHost: driverTurnstileHost,
    },
    tracking: {
      turnstileHost: trackingPage ? turnstileHost : null,
    },
  };

  const state = {
    turnstile: {
      contact: { widgetId: null, token: '' },
      driver: { widgetId: null, token: '' },
      tracking: { widgetId: null, token: '' },
    },
    contactInFlight: false,
    driverSignupInFlight: false,
    driverStatusLookupInFlight: false,
    driverReceiptReference: '',
    driverStatusLookupGeneration: 0,
    driverReviewNote: '',
    trackingStage: 'lookup',
    trackingReference: '',
    trackingSessionToken: '',
    trackingPayload: null,
    trackingRequestBanner: null,
    trackingLookupInFlight: false,
    trackingVerifyInFlight: false,
    trackingRequestInFlight: {
      reschedule_date: false,
      location_change: false,
      delivery_option: false,
      feedback: false,
      contact: false,
    },
    trackingRequestSequence: 0,
    trackingRequestSlots: {
      session: null,
      lookup: null,
      verify: null,
      reschedule_date: null,
      location_change: null,
      live: null,
      proof: null,
      options: null,
      delivery_option: null,
      feedback: null,
      contact: null,
    },
    mapPin: null,
    mapPinConfirmed: false,
    mapOverlayTrigger: null,
    mapLocateInFlight: false,
    mapLocateSeq: 0,
    mapStatus: { key: '', tone: 'neutral', raw: false },
    liveDelivery: { view: 'none', data: null, timer: null, lastFetchAt: 0, map: null, rect: null },
    proof: { view: 'none', data: null, items: [], dialogIndex: -1 },
    options: { view: 'none', data: null },
    feedback: { view: 'none', submitted: null },
    contact: { view: 'none', canSupport: false, canCourier: false, supportCaseOpen: false, notice: '' },
  };

  function getIntakeConfig(formKey) {
    return intakeForms[formKey] || null;
  }

  function getTurnstileConfig(formKey) {
    return turnstileConfigs[formKey] || null;
  }

  function resolveDefaultTurnstileKey() {
    if (trackingPage) return 'tracking';
    if (driverForm && !contactForm) return 'driver';
    return 'contact';
  }

  function getTurnstileState(formKey) {
    return state.turnstile[formKey] || null;
  }

  function releaseTrackingRequest(request) {
    if (!request || request.released) return;
    request.released = true;
    if (typeof request.release === 'function') request.release();
  }

  function finalizeTrackingRequestTurnstile(request) {
    if (!request || request.turnstileFinalized) return;
    request.turnstileFinalized = true;
    if (request.turnstileKey && request.turnstileToken) {
      finalizeTurnstileSubmission(request.turnstileKey, request.turnstileToken);
    }
  }

  function clearTrackingRequestLoadingStatus(request) {
    const statusEl = request?.statusEl;
    if (!statusEl || statusEl.dataset.trackingRequestOwner !== request.id) return;
    delete statusEl.dataset.trackingRequestOwner;
    setFormStatus(statusEl, '');
  }

  function claimTrackingRequestLoadingStatus(request) {
    if (!isCurrentTrackingRequest(request) || !request.statusEl) return;
    request.statusEl.dataset.trackingRequestOwner = request.id;
    setFormStatus(request.statusEl, 'track_status_loading');
  }

  function setOwnedTrackingRequestStatus(request, key, tone) {
    if (!isCurrentTrackingRequest(request) || !request.statusEl) return;
    if (request.statusEl.dataset.trackingRequestOwner === request.id) {
      delete request.statusEl.dataset.trackingRequestOwner;
    }
    setFormStatus(request.statusEl, key, tone);
  }

  function invalidateTrackingRequests(requestKeys = Object.keys(state.trackingRequestSlots)) {
    const keys = Array.isArray(requestKeys) ? requestKeys : [requestKeys];
    keys.forEach((requestKey) => {
      const request = state.trackingRequestSlots[requestKey];
      if (!request) return;
      state.trackingRequestSlots[requestKey] = null;
      clearTrackingRequestLoadingStatus(request);
      try {
        request.controller.abort();
      } catch {
        // ignore
      }
      finalizeTrackingRequestTurnstile(request);
      releaseTrackingRequest(request);
    });
  }

  function beginTrackingRequest(requestKey, {
    release,
    statusEl,
    supersedeKeys = [requestKey],
    turnstileKey = '',
    turnstileToken = '',
  } = {}) {
    invalidateTrackingRequests(supersedeKeys);
    state.trackingRequestSequence += 1;
    const request = {
      controller: new AbortController(),
      id: `${state.trackingRequestSequence}:${requestKey}`,
      key: requestKey,
      release,
      released: false,
      statusEl,
      turnstileFinalized: false,
      turnstileKey,
      turnstileToken,
    };
    state.trackingRequestSlots[requestKey] = request;
    return request;
  }

  function isCurrentTrackingRequest(request) {
    return Boolean(
      request
      && state.trackingRequestSlots[request.key] === request
    );
  }

  function hasTrackingMutationInFlight() {
    return Object.values(state.trackingRequestInFlight).some(Boolean);
  }

  function lockMutableControls(forms) {
    const controls = Array.from(new Set(
      forms
        .filter(Boolean)
        .flatMap((form) => [...form.querySelectorAll(
          'input:not([type="hidden"]):not([type="submit"]), select, textarea, button[type="button"]'
        )])
    )).map((control) => ({
      control,
      wasDisabled: Boolean(control.disabled),
    }));

    controls.forEach(({ control }) => {
      control.disabled = true;
    });

    return () => {
      controls.forEach(({ control, wasDisabled }) => {
        control.disabled = wasDisabled;
      });
    };
  }

  function finishTrackingRequest(request) {
    if (!request) return false;
    const isCurrent = isCurrentTrackingRequest(request);
    if (state.trackingRequestSlots[request.key] === request) {
      state.trackingRequestSlots[request.key] = null;
    }
    finalizeTrackingRequestTurnstile(request);
    clearTrackingRequestLoadingStatus(request);
    releaseTrackingRequest(request);
    return isCurrent;
  }

  function isMotionOn() {
    return root.dataset.motion !== 'off';
  }

  function isDarkTheme() {
    return root.dataset.theme === 'dark';
  }

  function getText(key, lang) {
    const entry = i18n[key];
    if (!entry) return '';
    return entry[lang] ?? entry.en ?? '';
  }

  function readStorageValue(kind, key) {
    try { return String(window[kind]?.getItem(key) || '').trim(); } catch { return ''; }
  }

  function writeStorageValue(kind, key, value) {
    try {
      if (value) window[kind]?.setItem(key, value);
      else window[kind]?.removeItem(key);
    } catch { /* Storage can be unavailable; keep the current in-memory state. */ }
  }

  let themeMode = 'system';

  function resolveSystemTheme() {
    return colorSchemeQuery && colorSchemeQuery.matches ? 'dark' : 'light';
  }

  function setTheme(mode) {
    themeMode = knownThemes.has(mode) ? mode : 'system';
    writeStorageValue('localStorage', THEME_STORAGE_KEY, themeMode === 'system' ? '' : themeMode);
    applyTheme(themeMode === 'system' ? resolveSystemTheme() : themeMode);
  }

  function applyTheme(next) {
    root.dataset.theme = next;

    labelThemeToggle(root.lang || 'en');

    refreshTurnstileTheme();
  }

  // Plain action button: its name says what a click does, so it carries no aria-pressed (#426).
  function labelThemeToggle(lang) {
    if (!themeToggle) return;
    const dark = isDarkTheme();
    themeToggle.textContent = getText(dark ? 'theme_light' : 'theme_dark', lang);
    themeToggle.setAttribute('aria-label', getText(dark ? 'theme_light_aria' : 'theme_dark_aria', lang));
  }

  let motionMode = 'system';

  function resolveSystemMotion() {
    return reducedMotionQuery && reducedMotionQuery.matches ? 'off' : 'on';
  }

  function setMotion(mode) {
    motionMode = knownMotions.has(mode) ? mode : 'system';
    writeStorageValue('localStorage', MOTION_STORAGE_KEY, motionMode === 'system' ? '' : motionMode);
    applyMotion(motionMode === 'system' ? resolveSystemMotion() : motionMode);
  }

  function labelMotionToggle(lang) {
    if (!motionToggle) return;
    motionToggle.textContent = getText(isMotionOn() ? 'motion_pause' : 'motion_play', lang);
    motionToggle.hidden = false;
  }

  function applyMotion(next) {
    root.dataset.motion = next;
    labelMotionToggle(root.lang || 'en');

    if (next === 'off') {
      // Entrance animations run once; show their targets so a later resume never leaves them hidden.
      document.querySelectorAll('.reveal, [data-reveal]').forEach((el) => el.classList.add('is-inview'));
      document.querySelectorAll('.compare-card, .cap-card, .grid-2 .card').forEach((el) => el.classList.add('is-card-visible'));
      document.querySelectorAll('.step-card').forEach((el) => el.classList.add('is-step-visible'));
      document.querySelectorAll('.step-connector').forEach((el) => el.classList.add('is-connector-drawn'));
      tiltEls.forEach((el) => {
        el.style.removeProperty('--rx');
        el.style.removeProperty('--ry');
      });
    }
  }

  function applyRuntimeLinks() {
    if (!runtimeHrefEls.length) return;
    runtimeHrefEls.forEach((el) => {
      const key = el.dataset.runtimeHref;
      const value = key && runtime[key];
      const next = typeof value === 'string' ? value.trim() : '';
      const hideWhenEmpty = el.dataset.runtimeHideEmpty === '1';

      if (!next) {
        if (hideWhenEmpty) el.hidden = true;
        return;
      }
      el.setAttribute('href', next);
      if (hideWhenEmpty) el.hidden = false;
    });
  }

  function applyTrackLinks() {
    const lang = root.lang || 'en';
    const href = buildTrackHref(lang);
    trackHrefEls.forEach((el) => {
      el.setAttribute('href', href);
    });
  }

  function applyHomeLinks() {
    const lang = root.lang || 'en';
    const href = buildHomeHref(lang);
    homeHrefEls.forEach((el) => {
      el.setAttribute('href', href);
    });
  }

  async function readJsonSafe(res) {
    if (!res) return null;
    try {
      const text = await res.text();
      if (!text) return null;
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function resolvePublicApiKey() {
    const direct = typeof runtime.supabaseAnonKey === 'string' ? runtime.supabaseAnonKey.trim() : '';
    if (direct) return direct;
    const fallback = typeof runtime.publicApiKey === 'string' ? runtime.publicApiKey.trim() : '';
    return fallback || '';
  }

  function withPublicEdgeHeaders(baseHeaders) {
    const headers = { ...(baseHeaders || {}) };
    const apiKey = resolvePublicApiKey();
    if (!apiKey) return headers;
    headers.apikey = apiKey;
    headers.authorization = `Bearer ${apiKey}`;
    return headers;
  }

  // --- Contact form ---

  function getMarketingParams() {
    const params = {};
    [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'gclid',
      'fbclid',
      'msclkid',
    ].forEach((key) => {
      const value = query.get(key);
      if (value) params[key] = value;
    });
    return params;
  }

  function setFormStatus(el, key, tone) {
    // setLang owns the fixed unavailable message. A reset or request result must leave it in place.
    if (!el || el.hasAttribute('data-i18n')) return;
    const lang = root.lang || 'en';
    if (key) el.dataset.statusKey = key;
    else delete el.dataset.statusKey;
    delete el.dataset.statusReference;
    el.textContent = key ? (getText(key, lang) || '') : '';
    el.classList.toggle('is-success', tone === 'success');
    el.classList.toggle('is-error', tone === 'error');
  }

  // Every landing form sets novalidate: a native bubble speaks the browser's language, not the page's
  // (#2575). Mark each broken field, tie it to the form's status line, focus the first, and explain it
  // there in English or Arabic. Editing a marked field clears its mark (see the input listener below).
  const fieldErrorStatusIds = new WeakMap();

  function validityErrorKey(field) {
    if (field.validity.valueMissing) return 'form_status_required';
    if (field.validity.typeMismatch && field.type === 'email') return 'form_status_invalid_email';
    if (field.validity.typeMismatch && field.type === 'url') return 'form_status_invalid_url';
    return 'form_status_invalid_format';
  }

  function describedByIds(field) {
    return (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
  }

  function clearFieldError(field) {
    if (!fieldErrorStatusIds.has(field)) return;
    const statusId = fieldErrorStatusIds.get(field);
    fieldErrorStatusIds.delete(field);
    field.removeAttribute('aria-invalid');
    const ids = describedByIds(field).filter((id) => id !== statusId);
    if (ids.length) field.setAttribute('aria-describedby', ids.join(' '));
    else field.removeAttribute('aria-describedby');
  }

  function validateFormFields(form, statusEl, reportStatus = (key) => setFormStatus(statusEl, key, 'error')) {
    const fields = [...form.elements].filter((field) => field.willValidate);
    fields.forEach(clearFieldError);
    const invalid = fields.filter((field) => !field.validity.valid);
    if (!invalid.length) return true;
    const statusId = statusEl?.id || '';
    invalid.forEach((field) => {
      field.setAttribute('aria-invalid', 'true');
      fieldErrorStatusIds.set(field, statusId);
      const ids = describedByIds(field);
      if (statusId && !ids.includes(statusId)) field.setAttribute('aria-describedby', [...ids, statusId].join(' '));
    });
    reportStatus(validityErrorKey(invalid[0]));
    invalid[0].focus();
    return false;
  }

  function setIntakeStatus(formKey, key, tone) {
    setFormStatus(getIntakeConfig(formKey)?.status, key, tone);
  }

  function resolveIntakeErrorKey(code, prefix) {
    const c = typeof code === 'string' ? code.trim() : '';
    if (!c) return `${prefix}_status_error`;
    if (c === 'turnstile_required' || c === 'turnstile_invalid') {
      const hasSiteKey = typeof runtime.turnstileSiteKey === 'string' && runtime.turnstileSiteKey.trim().length > 0;
      return hasSiteKey
        ? `${prefix}_status_turnstile_required`
        : `${prefix}_status_turnstile_misconfigured`;
    }
    if (c === 'invalid_email' || c === 'email_required') return `${prefix}_status_invalid_email`;
    if (c === 'full_name_required') return `${prefix}_status_full_name_required`;
    if (c === 'organization_required' || c === 'company_required') {
      return `${prefix}_status_organization_required`;
    }
    if (c === 'domain_not_allowed') return `${prefix}_status_domain_not_allowed`;
    if (c === 'domain_blocked') return `${prefix}_status_domain_blocked`;
    if (c === 'rate_limited') return `${prefix}_status_rate_limited`;
    if (c === 'disabled' || c === 'public_intake_not_allowed') return `${prefix}_status_disabled`;
    return `${prefix}_status_error`;
  }

  function resolveContactErrorKey(code) {
    return resolveIntakeErrorKey(code, 'form');
  }

  function resolveContactEndpoint() {
    return typeof runtime.contactEndpoint === 'string' ? runtime.contactEndpoint.trim() : '';
  }

  function resolveIntakeReceiptReference(data) {
    for (const entry of [data, data?.result]) {
      for (const key of ['request_id', 'id', 'reference', 'request_reference', 'public_reference']) {
        if (typeof entry?.[key] === 'string' && entry[key].trim()) return entry[key].trim();
      }
    }
    return '';
  }

  function appendBackendReference(element, reference) {
    if (!element || !reference) return;
    element.dataset.statusReference = reference;
    const label = getText('intake_receipt_reference', root.lang || 'en');
    element.textContent += ' ' + label.replace('{reference}', reference);
  }

  function refreshFormStatusesForLang(lang) {
    document.querySelectorAll('[data-status-key]').forEach((el) => {
      if (el.hasAttribute('data-i18n')) return;
      const key = el.dataset.statusKey;
      el.textContent = key ? (getText(key, lang) || '') : '';
      const reference = el.dataset.statusReference;
      if (reference) {
        const label = getText('intake_receipt_reference', lang);
        el.textContent += ' ' + label.replace('{reference}', reference);
      }
    });
  }

  function contactReceiptStatus(data, deduped) {
    const value = (key) => data?.[key] ?? data?.result?.[key];
    const status = String(value('queue_status') || value('status') || '').trim().toLowerCase();
    if (status === 'rejected' || status === 'declined') return 'form_status_rejected';
    if (value('auto_approve_applied') === true) return 'form_status_auto_approve_applied';
    if (status === 'provisioning') return 'form_status_provisioning';
    if (status === 'approved') return 'form_status_approved';
    return deduped ? 'form_status_deduped' : 'form_status_under_review';
  }


  const driverDocumentsForm = document.querySelector('[data-driver-documents-form]');
  const driverDocumentsFields = document.querySelector('[data-driver-documents-fields]');
  const driverDocumentsStatus = document.querySelector('[data-driver-documents-status]');
  let driverDocumentsToken = '';
  let driverDocumentsReview = '';
  let driverDocumentsEpoch = 0;
  let driverDocumentsRetry = '';
  let driverDocumentsPending = false;
  let driverDocumentsPayload = null;
  let driverDocumentsInFlight = false;
  let driverDocumentsStatusKey = '';

  function setDriverDocumentsStatus(key) {
    driverDocumentsStatusKey = key || '';
    if (driverDocumentsStatus) driverDocumentsStatus.textContent = key ? (getText(key, root.lang || 'en') || '') : '';
  }
  function resolveDriverDocumentLabel(type, index, lang) {
    if (!type) return getText('driver_documents_file', lang);
    const labelType = type === 'license' ? 'driver_license' : type.trim();
    return getText(`driver_documents_label_${labelType}`, lang)
      || getText('driver_documents_file_numbered', lang)
        .replace('{number}', new Intl.NumberFormat(lang).format(index + 1));
  }
  function refreshDriverDocumentsUiForLang() {
    if (!driverDocumentsForm || !driverDocumentsFields) return;
    const lang = root.lang || 'en';
    driverDocumentsFields.querySelectorAll('input[type="file"]').forEach((input, index) => {
      const title = input.closest('label')?.querySelector('span');
      if (!title) return;
      title.textContent = resolveDriverDocumentLabel(input.dataset.documentType || '', index, lang);
    });
    if (driverDocumentsStatusKey) {
      setDriverDocumentsStatus(driverDocumentsStatusKey);
    }
  }
  function lockDriverDocumentPayload() {
    const abandon = driverDocumentsForm?.querySelector('[data-driver-documents-abandon]');
    if (abandon) abandon.hidden = !driverDocumentsPending;
    for (const input of driverDocumentsForm?.querySelectorAll('input, textarea') || []) {
      input.disabled = driverDocumentsPending || Boolean(driverDocumentsPayload);
    }
  }
  function clearDriverDocuments() {
    driverDocumentsEpoch += 1;
    driverDocumentsToken = '';
    driverDocumentsReview = '';
    driverDocumentsRetry = '';
    driverDocumentsPending = false;
    driverDocumentsPayload = null;
    if (driverDocumentsForm) { driverDocumentsForm.hidden = true; driverDocumentsForm.reset(); }
    if (driverDocumentsFields) driverDocumentsFields.replaceChildren();
    setDriverDocumentsStatus('');
  }
  function showDriverDocuments(data, token) {
    if (!driverDocumentsForm || !driverDocumentsFields) return;
    if (data.application_state !== 'additional_documents_requested') { clearDriverDocuments(); return; }
    const types = [...new Set(Array.isArray(data.requested_documents) ? data.requested_documents : [])]
      .filter(type => typeof type === 'string' && type.trim());
    const review = JSON.stringify([data.document_review_revision, data.reviewed_at, types]);
    if (driverDocumentsToken === token && driverDocumentsReview === review) {
      refreshDriverDocumentsUiForLang();
      return;
    }
    clearDriverDocuments();
    driverDocumentsToken = token;
    driverDocumentsReview = review;
    driverDocumentsForm.hidden = false;
    const lang = root.lang || 'en';
    const addFile = (type, index) => {
      const label = document.createElement('label');
      const title = document.createElement('span');
      title.textContent = resolveDriverDocumentLabel(type, index, lang);
      const input = document.createElement('input');
      input.type = 'file'; input.name = 'document_file_' + index; input.id = 'driver-return-file-' + index;
      input.required = true; input.dataset.documentType = type;
      input.accept = 'image/jpeg,image/png,application/pdf,application/json';
      label.htmlFor = input.id; label.append(title, input); driverDocumentsFields.append(label);
    };
    types.forEach(addFile);
    if (!types.length) {
      const label = document.createElement('label');
      const title = document.createElement('span');
      title.dataset.i18n = 'driver_documents_type';
      title.textContent = getText('driver_documents_type', lang);
      const input = document.createElement('input');
      input.name = 'document_type'; input.id = 'driver-return-type'; input.required = true; input.maxLength = 100;
      label.htmlFor = input.id; label.append(title, input); driverDocumentsFields.append(label);
      addFile('', 0);
    }
    // The token-authorized status response recovers a durable attempt after page reload.
    if (data.document_return_attempt?.state === 'reserved' && typeof data.document_return_attempt.retry_key === 'string') {
      driverDocumentsRetry = data.document_return_attempt.retry_key;
      driverDocumentsPending = true;
      setDriverDocumentsStatus('driver_documents_pending');
    }
    lockDriverDocumentPayload();
    // The documents step has its own endpoint; without it the step shows as unavailable.
    if (!String(runtime.driverApplicationDocumentsEndpoint || '').trim()) {
      driverDocumentsForm.querySelectorAll('input, textarea, button').forEach((control) => { control.disabled = true; });
      setDriverDocumentsStatus('driver_status_missing_endpoint');
    }
  }
  async function submitDriverDocuments(mode = 'submit') {
    if (!driverDocumentsForm || driverDocumentsInFlight || state.driverSignupInFlight || state.driverStatusLookupInFlight || !driverDocumentsToken) return;
    if (mode === 'abandon' && !driverDocumentsPending) return;
    const endpoint = typeof runtime.driverApplicationDocumentsEndpoint === 'string' ? runtime.driverApplicationDocumentsEndpoint.trim() : '';
    if (!endpoint) { setDriverDocumentsStatus('driver_status_missing_endpoint'); return; }
    if (!driverDocumentsPending && !driverDocumentsPayload && !validateFormFields(driverDocumentsForm, driverDocumentsStatus, setDriverDocumentsStatus)) return;
    const submittedToken = driverDocumentsToken;
    const submittedEpoch = driverDocumentsEpoch;
    const stillCurrent = () => submittedToken === driverDocumentsToken && submittedEpoch === driverDocumentsEpoch;
    // Snapshot all mutable form data before the first asynchronous file read.
    const files = [...driverDocumentsForm.querySelectorAll('input[type="file"]')].map(input => ({
      file: input.files?.[0],
      type: input.dataset.documentType || driverDocumentsForm.elements.document_type?.value?.trim(),
    }));
    const note = driverDocumentsForm.elements.note?.value?.trim() || null;
    driverDocumentsInFlight = true;
    const release = lockMutableControls([driverDocumentsForm, driverStatusForm]);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), PUBLIC_REQUEST_TIMEOUT_MS);
    setDriverDocumentsStatus('driver_documents_sending');
    try {
      if (!driverDocumentsPending && !driverDocumentsPayload) {
        if (files.length > 12 || files.some(({ file }) => !file || file.size > 10 * 1024 * 1024)) {
          setDriverDocumentsStatus('driver_documents_limits'); return;
        }
        const documents = [];
        for (const { file, type } of files) {
          const base64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
            reader.onerror = reject; reader.readAsDataURL(file);
          });
          if (!stillCurrent() || controller.signal.aborted) return;
          documents.push({ type, file_name: file.name, content_type: file.type || 'application/octet-stream', base64 });
        }
        driverDocumentsRetry = crypto.randomUUID();
        driverDocumentsPayload = { documents, note };
      }
      if (!stillCurrent()) return;
      const body = JSON.stringify({ token: submittedToken, retry_key: driverDocumentsRetry,
        mode: mode === 'abandon' ? 'abandon' : driverDocumentsPending ? 'readback' : 'submit',
        ...(driverDocumentsPending ? {} : driverDocumentsPayload) });
      if (new TextEncoder().encode(body).byteLength > 16 * 1024 * 1024) {
        driverDocumentsRetry = ''; driverDocumentsPayload = null;
        setDriverDocumentsStatus('driver_documents_limits'); return;
      }
      driverDocumentsPending = true;
      const response = await fetch(endpoint, { method: 'POST', mode: 'cors', credentials: 'omit',
        headers: { accept: 'application/json', 'content-type': 'application/json' }, body, signal: controller.signal });
      const data = await readJsonSafe(response);
      if (!stillCurrent()) return;
      if (response.ok && data?.ok === true && data.application_state === 'documents_resubmitted') {
        clearDriverDocuments();
        setDriverStatusLookup('driver_documents_submitted', 'success');
      } else if (response.status === 404 && data?.state === 'not_found') {
        driverDocumentsPending = false;
        if (!driverDocumentsPayload) driverDocumentsRetry = '';
        setDriverDocumentsStatus('driver_documents_retry');
      } else if (response.status === 202 || response.status >= 500 || response.ok) {
        // A malformed HTTP 200 is not success or proof that application did not commit.
        setDriverDocumentsStatus('driver_documents_pending');
      } else {
        // Definite rejection: editable corrections must create a new payload, not replay old bytes.
        driverDocumentsPending = false; driverDocumentsRetry = ''; driverDocumentsPayload = null;
        setDriverDocumentsStatus('driver_documents_failed');
      }
    } catch {
      if (stillCurrent()) setDriverDocumentsStatus(driverDocumentsPending ? 'driver_documents_pending' : 'driver_documents_failed');
    } finally {
      window.clearTimeout(timeout); release(); driverDocumentsInFlight = false; lockDriverDocumentPayload();
    }
  }

  function resolveDriverSignupEndpoint() {
    const explicit = typeof runtime.driverSignupEndpoint === 'string'
      ? runtime.driverSignupEndpoint.trim()
      : '';
    return explicit;
  }

  function resolveDriverStatusEndpoint() {
    const explicit = typeof runtime.driverApplicationStatusEndpoint === 'string'
      ? runtime.driverApplicationStatusEndpoint.trim()
      : '';
    return explicit;
  }

  function setDriverStatusLookup(key, tone) {
    setFormStatus(driverStatusLookup, key, tone);
  }

  function setDriverReviewNote(note) {
    state.driverReviewNote = typeof note === 'string' ? note.trim() : '';
    if (!driverReviewNote) return;
    driverReviewNote.hidden = !state.driverReviewNote;
    driverReviewNote.textContent = state.driverReviewNote
      ? `${getText('driver_status_review_note', root.lang || 'en')}: ${state.driverReviewNote}`
      : '';
  }

  function persistDriverStatusToken(token) {
    const normalized = String(token || '').trim();
    if (!normalized) return;
    try {
      writeStorageValue('localStorage', DRIVER_STATUS_TOKEN_STORAGE_KEY, normalized);
    } catch {
      // ignore
    }
    if (driverStatusForm) {
      const input = driverStatusForm.querySelector('input[name="status_token"]');
      if (input) input.value = normalized;
    }
    if (driverStatusTokenNote) {
      const lang = root.lang || 'en';
      const savedText = getText('driver_status_token_saved', lang);
      if (savedText) {
        driverStatusTokenNote.dataset.i18n = 'driver_status_token_saved';
        driverStatusTokenNote.textContent = savedText;
      } else {
        delete driverStatusTokenNote.dataset.i18n;
        driverStatusTokenNote.textContent = normalized;
      }
    }
  }

  function hydrateDriverStatusToken() {
    try {
      const saved = readStorageValue('localStorage', DRIVER_STATUS_TOKEN_STORAGE_KEY);
      if (!saved || !driverStatusForm) return;
      const input = driverStatusForm.querySelector('input[name="status_token"]');
      if (input && !input.value) input.value = saved;
    } catch {
      // ignore
    }
  }

  function resolveDriverStatusKey(data) {
    const status = typeof data?.application_state === 'string' ? data.application_state.trim() : (typeof data?.status === 'string' ? data.status.trim() : '');
    if (status === 'additional_documents_requested') return 'driver_documents_requested';
    if (status === 'documents_resubmitted') return 'driver_documents_submitted';
    if (status === 'compliance_denied') return 'driver_status_compliance_denied';
    if (status === 'pending_review') return 'driver_status_pending';
    if (status === 'pending') return 'driver_status_pending';
    if (status === 'approved') return 'driver_status_approved';
    if (status === 'rejected') return 'driver_status_rejected';
    if (status === 'reverification_required') return 'driver_status_reverification';
    return 'driver_status_unknown';
  }

  function getDriverStatusInput() {
    if (!driverStatusForm) return null;
    return driverStatusForm.querySelector('input[name="status_token"]');
  }

  function revealDriverSection(options = {}) {
    const driverSection = document.getElementById('drivers');
    if (!driverSection) return;

    const focusStatus = Boolean(options.focusStatus);
    const focusTarget = focusStatus
      ? getDriverStatusInput()
      : (driverForm ? driverForm.querySelector('input[name="full_name"]') : null);

    driverSection.scrollIntoView({
      behavior: isMotionOn() ? 'smooth' : 'auto',
      block: 'start',
    });
    if (focusTarget && typeof focusTarget.focus === 'function') {
      focusTarget.focus({ preventScroll: true });
    }
  }

  async function applyDriverRoute() {
    if (driverRoute.mode === 'default') return;

    const isStatusRoute = driverRoute.mode === 'status';
    revealDriverSection({ focusStatus: isStatusRoute });

    if (!isStatusRoute) return;

    const input = getDriverStatusInput();
    const token = String(driverRoute.token || '').trim();
    if (!input || !token) return;

    input.value = token;
    persistDriverStatusToken(token);
    await submitDriverStatusLookup();
  }

  // --- Turnstile ---

  function hasTurnstile(formKey = resolveDefaultTurnstileKey()) {
    const config = getTurnstileConfig(formKey);
    return Boolean(config && config.turnstileHost && runtime.turnstileSiteKey);
  }

  function getTurnstileResponseInput(formKey = resolveDefaultTurnstileKey()) {
    const config = getTurnstileConfig(formKey);
    if (!config || !config.turnstileHost) return null;
    return config.turnstileHost.querySelector('input[name="cf-turnstile-response"]');
  }

  function clearTurnstileToken(formKey = resolveDefaultTurnstileKey()) {
    const turnstileState = getTurnstileState(formKey);
    if (turnstileState) turnstileState.token = '';
    const input = getTurnstileResponseInput(formKey);
    if (input && typeof input.value === 'string') input.value = '';
    input?.removeAttribute('value');
  }

  function getTurnstileToken(formKey = resolveDefaultTurnstileKey()) {
    const turnstileState = getTurnstileState(formKey);
    const token = typeof turnstileState?.token === 'string' ? turnstileState.token.trim() : '';
    if (token) return token;
    const input = getTurnstileResponseInput(formKey);
    const inputValue = input && typeof input.value === 'string' ? input.value.trim() : '';
    return inputValue || String(input?.getAttribute('value') || '').trim();
  }

  function setTurnstileVisibility(formKey = resolveDefaultTurnstileKey()) {
    const config = getTurnstileConfig(formKey);
    if (!config || !config.turnstileHost) return;
    config.turnstileHost.style.display = hasTurnstile(formKey) ? '' : 'none';
  }

  function renderTurnstile(formKey = resolveDefaultTurnstileKey()) {
    if (!hasTurnstile(formKey)) return;
    const api = window.turnstile;
    if (!api || typeof api.render !== 'function') return;
    const config = getTurnstileConfig(formKey);
    const turnstileState = getTurnstileState(formKey);
    if (!config || !config.turnstileHost || !turnstileState) return;

    clearTurnstileToken(formKey);

    try {
      if (turnstileState.widgetId && typeof api.remove === 'function') {
        api.remove(turnstileState.widgetId);
      }
    } catch {
      // ignore
    }

    turnstileState.widgetId = null;
    config.turnstileHost.innerHTML = '';

    const theme = isDarkTheme() ? 'dark' : 'light';

    try {
      turnstileState.widgetId = api.render(config.turnstileHost, {
        sitekey: String(runtime.turnstileSiteKey),
        theme,
        callback: (token) => {
          turnstileState.token = String(token || '');
        },
        'expired-callback': () => {
          turnstileState.token = '';
        },
        'error-callback': () => {
          turnstileState.token = '';
        },
      });
    } catch {
      // ignore
    }
  }

  function ensureTurnstile() {
    Object.keys(turnstileConfigs).forEach((formKey) => setTurnstileVisibility(formKey));
    if (!Object.keys(turnstileConfigs).some((formKey) => hasTurnstile(formKey))) return;
    if (window.turnstile && typeof window.turnstile.render === 'function') {
      Object.keys(turnstileConfigs).forEach((formKey) => renderTurnstile(formKey));
      return;
    }
    if (document.readyState !== 'complete') {
      window.addEventListener('load', ensureTurnstile, { once: true });
      return;
    }
    if (document.querySelector('script[data-turnstile-api]')) return;

    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.defer = true;
    script.dataset.turnstileApi = 'true';
    script.onload = () => {
      Object.keys(turnstileConfigs).forEach((formKey) => renderTurnstile(formKey));
    };
    document.head.appendChild(script);
  }

  function resetTurnstile(formKey = resolveDefaultTurnstileKey()) {
    clearTurnstileToken(formKey);
    const api = window.turnstile;
    const turnstileState = getTurnstileState(formKey);
    if (!api || !turnstileState || !turnstileState.widgetId) return;
    try {
      if (typeof api.reset === 'function') api.reset(turnstileState.widgetId);
    } catch {
      // ignore
    }
  }

  function finalizeTurnstileSubmission(formKey, submittedToken) {
    const consumedToken = String(submittedToken || '').trim();
    if (!hasTurnstile(formKey) || !consumedToken) return;
    const currentToken = getTurnstileToken(formKey);
    if (currentToken && currentToken !== consumedToken) return;
    resetTurnstile(formKey);
  }

  function refreshTurnstileTheme() {
    if (!Object.keys(turnstileConfigs).some((formKey) => hasTurnstile(formKey))) return;
    if (!window.turnstile || typeof window.turnstile.render !== 'function') return;
    Object.keys(turnstileConfigs).forEach((formKey) => renderTurnstile(formKey));
  }

  function parseCsvList(rawValue) {
    return String(rawValue || '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  async function submitContactRequest(action = 'contact') {
    const config = getIntakeConfig(action);
    if (!config || !config.form) return;
    if (state.contactInFlight) return;

    const contactEndpoint = action === 'tenant'
      ? String(runtime.tenantSignupEndpoint || '').trim() : resolveContactEndpoint();
    if (!contactEndpoint) {
      setIntakeStatus(action, action === 'tenant' ? 'tenant_form_status_missing_endpoint' : 'form_status_missing_endpoint', 'error');
      return;
    }

    if (!validateFormFields(config.form, config.status)) return;

    const turnstileToken = getTurnstileToken('contact');
    if (hasTurnstile('contact') && !turnstileToken) {
      setIntakeStatus(action, 'form_status_turnstile_required', 'error');
      return;
    }

    const fd = new FormData(config.form);
    const volume = String(fd.get('volume') || '').trim();
    const role = String(fd.get('role') || '').trim();
    const requestContext = String(fd.get('request_context') || '').trim();
    const organizationName = String(fd.get('organization_name') || '').trim();
    const marketingParams = getMarketingParams();
    const payload = {
      email: String(fd.get('email') || '').trim(),
      full_name: String(fd.get('full_name') || '').trim(),
      organization_name: organizationName,
      company: organizationName,
      website_url: String(fd.get('website_url') || '').trim(),
      volume,
      role,
      notes: String(fd.get('notes') || '').trim(),
      locale: root.lang || 'en',
      page_url: window.location.href,
      referrer: document.referrer || '',
      marketing: {
        ...marketingParams,
        ...(volume ? { monthly_volume: volume } : {}),
        ...(role ? { role } : {}),
        ...(requestContext ? { request_context: requestContext } : {}),
      },
      turnstile_token: hasTurnstile('contact') ? turnstileToken : undefined,
    };

    state.contactInFlight = true;
    const wasSubmitDisabled = Boolean(config.submitBtn?.disabled);
    const releaseMutableControlLock = lockMutableControls([config.form]);
    if (config.submitBtn) config.submitBtn.disabled = true;
    setIntakeStatus(action, 'form_status_sending');

    const ctrl = new AbortController();
    const timeoutId = window.setTimeout(() => ctrl.abort(), PUBLIC_REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(contactEndpoint, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        headers: withPublicEdgeHeaders({
          accept: 'application/json',
          'content-type': 'application/json',
        }),
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });

      const data = await readJsonSafe(res);

      if (!res.ok) {
        const code = data && typeof data === 'object' ? data?.error?.code : '';
        setIntakeStatus(action, resolveContactErrorKey(code), 'error');
        return;
      }

      if (!data || typeof data !== 'object' || data.ok !== true) {
        setIntakeStatus(action, resolveContactErrorKey(data?.error?.code), 'error');
        return;
      }

      const reference = resolveIntakeReceiptReference(data);
      // Tenant signup is only accepted with a backend reference; keep the form for a retry.
      if (action === 'tenant' && !reference) {
        setIntakeStatus(action, resolveContactErrorKey(''), 'error');
        return;
      }

      const deduped = Boolean(data && typeof data === 'object' && data.deduped === true);
      setIntakeStatus(
        action,
        contactReceiptStatus(data, deduped),
        'success'
      );
      appendBackendReference(config.status, reference);
      config.form.reset();
    } catch (error) {
      setIntakeStatus(action, error?.name === 'AbortError' ? 'form_status_timeout' : 'form_status_error', 'error');
    } finally {
      state.contactInFlight = false;
      window.clearTimeout(timeoutId);
      finalizeTurnstileSubmission('contact', turnstileToken);
      releaseMutableControlLock();
      if (config.submitBtn) config.submitBtn.disabled = wasSubmitDisabled;
    }
  }

  async function submitDriverRequest() {
    const config = getIntakeConfig('driver');
    if (!config || !config.form) return;
    if (state.driverSignupInFlight || state.driverStatusLookupInFlight || driverDocumentsInFlight) return;

    const driverEndpoint = resolveDriverSignupEndpoint();
    const entryKey = typeof runtime.driverSignupEntryKey === 'string' ? runtime.driverSignupEntryKey.trim() : '';
    if (!driverEndpoint || !entryKey) {
      setIntakeStatus('driver', 'driver_form_status_missing_endpoint', 'error');
      return;
    }

    if (!validateFormFields(config.form, config.status)) return;

    const turnstileToken = getTurnstileToken('driver');
    if (hasTurnstile('driver') && !turnstileToken) {
      setIntakeStatus('driver', 'driver_form_status_turnstile_required', 'error');
      return;
    }

    const fd = new FormData(config.form);
    const city = String(fd.get('city') || '').trim();
    const vehicleType = String(fd.get('vehicle_type') || '').trim();
    const languages = parseCsvList(fd.get('languages'));
    const capabilities = parseCsvList(fd.get('capabilities'));
    const payload = {
      entry_key: entryKey,
      email: String(fd.get('email') || '').trim(),
      full_name: String(fd.get('full_name') || '').trim(),
      organization_name: String(fd.get('organization_name') || '').trim(),
      phone: String(fd.get('phone') || '').trim(),
      locale: root.lang || 'en',
      page_url: window.location.href,
      referrer: document.referrer || '',
      experience_summary: String(fd.get('experience_summary') || '').trim(),
      capabilities_requested: capabilities,
      verification_documents: [],
      marketing: {
        ...getMarketingParams(),
        ...(city ? { city } : {}),
        ...(vehicleType ? { vehicle_type: vehicleType } : {}),
        ...(languages.length ? { languages } : {}),
      },
      turnstile_token: hasTurnstile('driver') ? turnstileToken : undefined,
    };

    state.driverSignupInFlight = true;
    const wasSubmitDisabled = Boolean(config.submitBtn?.disabled);
    const releaseMutableControlLock = lockMutableControls([config.form]);
    if (config.submitBtn) config.submitBtn.disabled = true;
    setIntakeStatus('driver', 'driver_form_status_sending');

    const ctrl = new AbortController();
    const timeoutId = window.setTimeout(() => ctrl.abort(), PUBLIC_REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(driverEndpoint, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });

      const data = await readJsonSafe(res);

      if (!res.ok) {
        const code = data && typeof data === 'object' ? data?.error?.code : '';
        setIntakeStatus('driver', resolveIntakeErrorKey(code, 'driver_form'), 'error');
        return;
      }

      if (!data || typeof data !== 'object' || data.ok !== true) {
        setIntakeStatus('driver', resolveIntakeErrorKey(data?.error?.code, 'driver_form'), 'error');
        return;
      }

      clearDriverDocuments();
      state.driverReceiptReference = resolveIntakeReceiptReference(data);
      const deduped = Boolean(data && typeof data === 'object' && data.deduped === true);
      const statusToken = data && typeof data === 'object'
        ? String(data.application_status_token || '').trim()
        : '';
      setIntakeStatus(
        'driver',
        deduped ? 'driver_form_status_deduped' : 'driver_form_status_under_review',
        'success'
      );
      appendBackendReference(config.status, state.driverReceiptReference);
      if (statusToken) {
        persistDriverStatusToken(statusToken);
        setDriverStatusLookup('driver_status_token_saved', 'success');
        if (resolveDriverStatusEndpoint()) await submitDriverStatusLookup({ fromSignup: true, receiptReference: state.driverReceiptReference });
      }
      config.form.reset();
    } catch (error) {
      setIntakeStatus('driver', error?.name === 'AbortError' ? 'driver_form_status_timeout' : 'driver_form_status_error', 'error');
    } finally {
      state.driverSignupInFlight = false;
      window.clearTimeout(timeoutId);
      finalizeTurnstileSubmission('driver', turnstileToken);
      releaseMutableControlLock();
      if (config.submitBtn) config.submitBtn.disabled = wasSubmitDisabled;
    }
  }

  async function submitDriverStatusLookup(options = {}) {
    if (!driverStatusForm) return;
    // Only the owning signup may continue into its immediate status refresh.
    if (state.driverStatusLookupInFlight || driverDocumentsInFlight || (state.driverSignupInFlight && options.fromSignup !== true)) return;
    setDriverReviewNote('');

    const statusEndpoint = resolveDriverStatusEndpoint();
    if (!statusEndpoint) {
      setDriverStatusLookup('driver_status_missing_endpoint', 'error');
      return;
    }

    if (!validateFormFields(driverStatusForm, driverStatusLookup)) return;

    const fd = new FormData(driverStatusForm);
    const token = String(fd.get('status_token') || '').trim();
    if (!token) {
      setDriverStatusLookup('driver_status_missing_token', 'error');
      return;
    }

    const generation = ++state.driverStatusLookupGeneration;
    const isCurrentLookup = () => generation === state.driverStatusLookupGeneration
      && String(getDriverStatusInput()?.value || '').trim() === token;
    state.driverStatusLookupInFlight = true;
    const wasSubmitDisabled = Boolean(driverStatusSubmitBtn?.disabled);
    const releaseMutableControlLock = lockMutableControls([driverStatusForm]);
    if (driverStatusSubmitBtn) driverStatusSubmitBtn.disabled = true;
    setDriverStatusLookup('driver_status_status_lookup');

    const ctrl = new AbortController();
    const timeoutId = window.setTimeout(() => ctrl.abort(), PUBLIC_REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(statusEndpoint, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token }),
        signal: ctrl.signal,
      });

      const data = await readJsonSafe(res);
      if (!isCurrentLookup()) return;

      if (!res.ok) {
        const code = data && typeof data === 'object' ? data?.error?.code : '';
        clearDriverDocuments();
        setDriverStatusLookup(code === 'not_found' || code === 'request_not_found' ? 'driver_status_not_found' : 'driver_status_error', 'error');
        return;
      }

      if (!data || typeof data !== 'object' || data.ok !== true) {
        const code = data?.error?.code;
        clearDriverDocuments();
        setDriverStatusLookup(code === 'not_found' ? 'driver_status_not_found' : 'driver_status_error', 'error');
        return;
      }

      persistDriverStatusToken(token);
      showDriverDocuments(data, token);
      setDriverReviewNote(data?.review_reason);
      setDriverStatusLookup(resolveDriverStatusKey(data), 'success');
      if (options.receiptReference && options.receiptReference === state.driverReceiptReference) {
        setIntakeStatus('driver', resolveDriverStatusKey(data), 'success');
        appendBackendReference(driverStatus, options.receiptReference);
      }
    } catch (error) {
      if (!isCurrentLookup()) return;
      clearDriverDocuments();
      setDriverStatusLookup(error?.name === 'AbortError' ? 'driver_status_timeout' : 'driver_status_error', 'error');
    } finally {
      state.driverStatusLookupInFlight = false;
      window.clearTimeout(timeoutId);
      releaseMutableControlLock();
      if (driverStatusSubmitBtn) driverStatusSubmitBtn.disabled = wasSubmitDisabled;
    }
  }

  // --- Public tracking ---

  const TRACKING_SESSION_KEY = 'masarx_tracking_session_v1';

  function resolveTrackingEndpoint() {
    return typeof runtime.trackingEndpoint === 'string' ? runtime.trackingEndpoint.trim() : '';
  }

  function resolveTrackingUrl(action) {
    const endpoint = resolveTrackingEndpoint();
    if (!endpoint) return '';
    const suffix = String(action || '').replace(/^\/+/, '');
    if (!suffix) return endpoint;
    if (endpoint.startsWith('/')) return `${endpoint.replace(/\/+$/g, '')}/${suffix}`;
    try {
      const url = new URL(endpoint);
      url.pathname = `${url.pathname.replace(/\/+$/g, '')}/${suffix}`;
      return url.toString();
    } catch {
      return '';
    }
  }

  let lastFocusedTrackingStage = null;

  // Returns true when it moved focus to the new stage's heading (#1274, WCAG 2.4.3).
  function setTrackingStage(stage) {
    const stages = { lookup: lookupStage, verify: verifyStage, results: resultsStage };
    const active = document.activeElement;
    // A disabled submit button drops focus to the body, so fall back to the stage that last held focus.
    const focusStage = active && active !== document.body ? active.closest('[data-track-stage]') : lastFocusedTrackingStage;
    const moveFocus = Boolean(focusStage && !focusStage.hidden && focusStage !== stages[stage]);
    state.trackingStage = stage;
    if (lookupStage) lookupStage.hidden = stage !== 'lookup';
    if (verifyStage) verifyStage.hidden = stage !== 'verify';
    if (resultsStage) resultsStage.hidden = stage !== 'results';
    refreshTrackingRequestsLinks();
    if (stage === 'results') {
      ensureTrackingMap('inline');
      invalidateMap(mapControllers.inline);
      if (state.mapPin) focusMapOnPin(mapControllers.inline, mapControllers.inline.map?.getZoom() || mapRuntime.defaultZoom);
    }
    const heading = moveFocus && stages[stage]?.querySelector('h2[tabindex="-1"]');
    if (heading) heading.focus();
    return Boolean(heading);
  }

  function refreshTrackingRequestsLinks() {
    const hasResults = state.trackingStage === 'results';
    const key = hasResults ? 'track_nav_actions' : 'track_nav_lookup';
    trackRequestsLinks.forEach((link) => {
      link.setAttribute('href', hasResults ? '#actions' : '#lookup');
      link.dataset.i18n = key;
      link.textContent = getText(key, root.lang || 'en');
    });
  }

  function focusTrackingReferenceInput({ preventScroll = false } = {}) {
    const input = trackLookupForm && trackLookupForm.querySelector('input[name="reference"]');
    if (!input) return;
    input.focus({ preventScroll });
    if (typeof input.select === 'function') input.select();
  }

  function resetTrackingFlow({ clearReference = true, scroll = false } = {}) {
    if (hasTrackingMutationInFlight()) return false;
    invalidateTrackingRequests();
    stopLiveDelivery();
    resetProof();
    resetOptions();
    resetFeedback();
    resetContact();
    saveTrackingSession('');
    state.trackingReference = '';
    state.trackingPayload = null;
    closeMapOverlay();
    clearTrackingRequestBanner();

    if (trackLookupForm) {
      if (clearReference) trackLookupForm.reset();
      setFormStatus(trackLookupStatus, '');
    }
    if (trackVerifyForm) {
      trackVerifyForm.reset();
      setFormStatus(trackVerifyStatus, '');
    }
    if (trackRescheduleForm) {
      trackRescheduleForm.reset();
      setFormStatus(trackRescheduleStatus, '');
      delete trackRescheduleForm.dataset.available;
    }
    if (trackLocationForm) {
      trackLocationForm.reset();
      setFormStatus(trackLocationStatus, '');
    }

    resetMapPin();
    const movedFocus = setTrackingStage('lookup');
    resetTurnstile();

    const scrollTarget = scroll && lookupStage;
    if (scrollTarget) {
      scrollTarget.scrollIntoView({ behavior: isMotionOn() ? 'smooth' : 'auto', block: 'start' });
    }
    if (!movedFocus) focusTrackingReferenceInput({ preventScroll: Boolean(scrollTarget) });
    return true;
  }

  function resolveTrackingErrorKey(code) {
    const normalized = typeof code === 'string' ? code.trim() : '';
    if (!normalized) return 'track_status_error';
    if (normalized === 'turnstile_required' || normalized === 'turnstile_invalid') return 'track_status_turnstile_required';
    if (normalized === 'invalid_reference') return 'track_status_invalid_reference';
    if (normalized === 'verification_failed') return 'track_status_verification_failed';
    if (normalized === 'invalid_session') return 'track_status_invalid_session';
    if (normalized === 'invalid_request') return 'track_status_invalid_request';
    if (normalized === 'rate_limited') return 'track_status_rate_limited';
    if (normalized === 'disabled') return 'track_status_disabled';
    return 'track_status_error';
  }

  function resolveTrackingRequestStatusKey(outcome) {
    if (outcome === 'applied') return 'track_status_request_applied';
    if (outcome === 'rejected') return 'track_status_request_rejected';
    return 'track_status_request_pending_review';
  }

  function clearTrackingRequestBanner() {
    state.trackingRequestBanner = null;
    if (!trackRequestBanner) return;
    trackRequestBanner.hidden = true;
    delete trackRequestBanner.dataset.tone;
    if (trackRequestBannerBadge) trackRequestBannerBadge.textContent = '';
    if (trackRequestBannerText) trackRequestBannerText.textContent = '';
    if (trackRequestBannerCase) {
      delete trackRequestBannerCase.dataset.statusReference;
      trackRequestBannerCase.textContent = '';
      trackRequestBannerCase.hidden = true;
    }
  }

  function setTrackingRequestBanner(outcome, data) {
    const reference = typeof data?.support_case_id === 'string' ? data.support_case_id.trim() : '';
    state.trackingRequestBanner = { outcome, support_case_id: reference };
    if (!trackRequestBanner || !trackRequestBannerBadge || !trackRequestBannerText) return;
    const normalized = typeof outcome === 'string' ? outcome.trim().toLowerCase() : '';
    const tone = normalized === 'applied' ? 'success' : normalized === 'rejected' ? 'danger' : 'warning';
    const badgeKey = normalized === 'applied'
      ? 'track_request_outcome_applied'
      : normalized === 'rejected'
        ? 'track_request_outcome_rejected'
        : 'track_request_outcome_pending_review';
    const textKey = normalized === 'applied'
      ? 'track_request_banner_applied'
      : normalized === 'rejected'
        ? 'track_request_banner_rejected'
        : 'track_request_banner_pending_review';

    trackRequestBanner.dataset.tone = tone;
    trackRequestBannerBadge.textContent = getText(badgeKey, root.lang || 'en') || '';
    trackRequestBannerText.textContent = getText(textKey, root.lang || 'en') || '';
    if (trackRequestBannerCase) {
      delete trackRequestBannerCase.dataset.statusReference;
      trackRequestBannerCase.textContent = '';
      trackRequestBannerCase.hidden = !reference;
      appendBackendReference(trackRequestBannerCase, reference);
    }
    trackRequestBanner.hidden = false;
  }

  function formatDate(value) {
    if (!value) return getText('track_not_available', root.lang || 'en') || '';
    try {
      const formatter = new Intl.DateTimeFormat(root.lang || 'en', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
      return formatter.format(new Date(value));
    } catch {
      return String(value);
    }
  }

  function formatTrackingLabel(value) {
    const raw = String(value || '').trim();
    if (!raw) return getText('track_not_available', root.lang || 'en') || '';

    const normalized = raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!normalized) return getText('track_not_available', root.lang || 'en') || '';

    if ((root.lang || 'en') === 'ar') return normalized;
    return normalized.replace(/\b([a-z])/g, (match) => match.toUpperCase());
  }

  function resolveTrackingValueLabel(kind, value) {
    const raw = String(value || '').trim();
    if (!raw) return getText('track_not_available', root.lang || 'en') || '';

    const normalizedKey = raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (normalizedKey) {
      const translated = getText(`track_${kind}_value_${normalizedKey}`, root.lang || 'en');
      if (translated) return translated;
    }

    return formatTrackingLabel(raw);
  }

  function formatDateRange(startAt, endAt, fallbackDate) {
    const label = formatTrackingTimeRange(startAt || endAt, endAt || startAt, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      calendar: 'gregory',
      hour12: true,
    });
    return label || formatDate(fallbackDate || startAt || endAt);
  }

  function saveTrackingSession(token) {
    state.trackingSessionToken = token || '';
    writeStorageValue('sessionStorage', TRACKING_SESSION_KEY, token);
  }

  function loadTrackingSession() {
    return readStorageValue('sessionStorage', TRACKING_SESSION_KEY);
  }

  function setRescheduleAvailability(dates, enabled, { preserveStatus = false } = {}) {
    if (!trackRescheduleForm || !trackDateSelect) return;

    const availableDates = Array.isArray(dates) ? dates.filter(Boolean) : [];
    const isAvailable = enabled !== false && availableDates.length > 0;
    const mutationLocked = hasTrackingMutationInFlight();
    const preserveCurrentStatus = preserveStatus || mutationLocked;
    trackDateSelect.disabled = !isAvailable || mutationLocked;
    if (!isAvailable) trackDateSelect.value = '';

    const notesField = trackRescheduleForm.querySelector('textarea[name="notes"]');
    if (notesField) notesField.disabled = !isAvailable || mutationLocked;
    if (trackRescheduleSubmitBtn) trackRescheduleSubmitBtn.disabled = !isAvailable || mutationLocked;
    trackRescheduleForm.dataset.available = isAvailable ? '1' : '0';

    if (!isAvailable) {
      if (!preserveCurrentStatus) setFormStatus(trackRescheduleStatus, 'track_reschedule_unavailable');
      return;
    }

    if (!preserveCurrentStatus && !trackRescheduleStatus?.classList.contains('is-success')) {
      setFormStatus(trackRescheduleStatus, '');
    }
  }

  function reapplyTrackingMutationPolicy() {
    const tracking = state.trackingPayload && typeof state.trackingPayload === 'object'
      ? state.trackingPayload.tracking || state.trackingPayload
      : null;
    if (!tracking) return;
    const reschedule = tracking.actions?.reschedule || {};
    setRescheduleAvailability(
      reschedule.available_dates,
      reschedule.enabled,
      { preserveStatus: true }
    );
  }

  function renderTrackingDates(rescheduleAction, { preserveStatus = false } = {}) {
    if (!trackDateSelect) return;
    const reschedule = rescheduleAction && typeof rescheduleAction === 'object' ? rescheduleAction : {};
    const dates = Array.isArray(reschedule.available_dates) ? reschedule.available_dates.filter(Boolean) : [];
    const selected = trackDateSelect.value;
    const placeholder = getText('track_reschedule_placeholder', root.lang || 'en') || '';
    trackDateSelect.innerHTML = '';
    const emptyOption = document.createElement('option');
    emptyOption.value = '';
    emptyOption.textContent = placeholder;
    trackDateSelect.appendChild(emptyOption);

    dates.forEach((date) => {
      const option = document.createElement('option');
      option.value = String(date || '');
      option.textContent = formatDate(date);
      trackDateSelect.appendChild(option);
    });

    if (selected && dates.some((date) => String(date || '') === selected)) {
      trackDateSelect.value = selected;
    }

    setRescheduleAvailability(dates, reschedule.enabled, { preserveStatus });
  }

  function renderTrackingTimeline(items) {
    if (!trackTimeline) return;
    trackTimeline.innerHTML = '';
    const lang = root.lang || 'en';
    const timelineItems = Array.isArray(items) ? items : [];
    if (!timelineItems.length) {
      const empty = document.createElement('li');
      empty.className = 'track-timeline-empty';
      empty.textContent = getText('track_timeline_empty', lang) || '';
      trackTimeline.appendChild(empty);
      return;
    }

    timelineItems.forEach((item) => {
      const row = document.createElement('li');
      row.className = 'track-timeline-item';
      const status = document.createElement('strong');
      status.textContent = resolveTrackingValueLabel('status', item?.summary || item?.status || item?.action_type || '');
      const meta = document.createElement('span');
      meta.textContent = formatDate(item?.timestamp);
      row.appendChild(status);
      row.appendChild(meta);
      trackTimeline.appendChild(row);
    });
  }

  function renderTrackingPayload(payload, { preserveLanguageSwitchState = false } = {}) {
    state.trackingPayload = payload;
    const tracking = payload && typeof payload === 'object' ? payload.tracking || payload : null;
    const shipment = tracking?.shipment || {};
    const recipient = tracking?.recipient || {};
    const address = tracking?.address || {};
    const timeline = tracking?.timeline || [];
    const actions = tracking?.actions || {};
    const reference = shipment.client_reference_number || shipment.carrier_reference_number || shipment.tracking_number || '';

    if (trackShipmentReference) trackShipmentReference.textContent = reference || '';
    if (trackShipmentTracking) trackShipmentTracking.textContent = shipment.tracking_number || '';
    if (trackShipmentClientRef) trackShipmentClientRef.textContent = shipment.client_reference_number || (getText('track_not_available', root.lang || 'en') || '');
    if (trackShipmentCarrierRef) trackShipmentCarrierRef.textContent = shipment.carrier_reference_number || (getText('track_not_available', root.lang || 'en') || '');
    if (trackShipmentStatus) trackShipmentStatus.textContent = resolveTrackingValueLabel('status', shipment.status);
    if (trackShipmentService) trackShipmentService.textContent = shipment.service_type ? resolveTrackingValueLabel('service', shipment.service_type) : (getText('track_not_available', root.lang || 'en') || '');
    setBdiText(trackShipmentPromise, formatDateRange(
      shipment.promised_window_start_at,
      shipment.promised_window_end_at,
      shipment.promised_delivery_date
    ));
    if (trackShipmentCreated) trackShipmentCreated.textContent = formatDate(shipment.created_at);
    if (trackRecipientName) trackRecipientName.textContent = recipient.name || '';
    if (trackRecipientPhone) trackRecipientPhone.textContent = recipient.phone || '';
    if (trackRecipientEmail) trackRecipientEmail.textContent = recipient.email || '';
    if (trackAddressCity) trackAddressCity.textContent = address.city || (getText('track_not_available', root.lang || 'en') || '');
    if (trackAddressDistrict) trackAddressDistrict.textContent = address.district || (getText('track_not_available', root.lang || 'en') || '');
    if (trackAddressShort) trackAddressShort.textContent = address.short_national_address || (getText('track_not_available', root.lang || 'en') || '');

    renderTrackingTimeline(timeline);
    renderTrackingDates(actions?.reschedule || {}, { preserveStatus: preserveLanguageSwitchState });
    const request = tracking?.request;
    if (typeof request?.outcome === 'string' && request.outcome.trim()) {
      setTrackingRequestBanner(request.outcome, request);
    } else if (preserveLanguageSwitchState && state.trackingRequestBanner) {
      setTrackingRequestBanner(state.trackingRequestBanner.outcome, state.trackingRequestBanner);
    } else {
      clearTrackingRequestBanner();
    }
  }

  function captureTrackingRequestDraft(kind) {
    if (kind === 'reschedule_date' && trackRescheduleForm) {
      const notesField = trackRescheduleForm.querySelector('textarea[name="notes"]');
      return {
        requested_date: String(trackDateSelect?.value || '').trim(),
        notes: String(notesField?.value || '').trim(),
      };
    }
    if (kind === 'location_change' && trackLocationForm) {
      const addressField = trackLocationForm.querySelector('textarea[name="address_text"]');
      const shortField = trackLocationForm.querySelector('input[name="short_national_address"]');
      const landmarkField = trackLocationForm.querySelector('input[name="landmark"]');
      const dropPointField = trackLocationForm.querySelector('textarea[name="drop_point"]');
      const notesField = trackLocationForm.querySelector('textarea[name="notes"]');
      return {
        address_text: String(addressField?.value || '').trim(),
        short_national_address: String(shortField?.value || '').trim(),
        landmark: String(landmarkField?.value || '').trim(),
        drop_point: String(dropPointField?.value || '').trim(),
        notes: String(notesField?.value || '').trim(),
        map_pin: state.mapPin ? { lat: state.mapPin.lat, lng: state.mapPin.lng } : null,
        map_pin_confirmed: Boolean(state.mapPinConfirmed),
      };
    }
    return null;
  }

  function restoreTrackingRequestDraft(kind, draft) {
    if (!draft || typeof draft !== 'object') return;
    if (kind === 'reschedule_date' && trackRescheduleForm) {
      if (trackDateSelect && typeof draft.requested_date === 'string') {
        if ([...trackDateSelect.options].some((option) => option.value === draft.requested_date)) {
          trackDateSelect.value = draft.requested_date;
        }
      }
      const notesField = trackRescheduleForm.querySelector('textarea[name="notes"]');
      if (notesField && typeof draft.notes === 'string') notesField.value = draft.notes;
      return;
    }
    if (kind === 'location_change' && trackLocationForm) {
      const addressField = trackLocationForm.querySelector('textarea[name="address_text"]');
      const shortField = trackLocationForm.querySelector('input[name="short_national_address"]');
      const landmarkField = trackLocationForm.querySelector('input[name="landmark"]');
      const dropPointField = trackLocationForm.querySelector('textarea[name="drop_point"]');
      const notesField = trackLocationForm.querySelector('textarea[name="notes"]');
      if (addressField && typeof draft.address_text === 'string') addressField.value = draft.address_text;
      if (shortField && typeof draft.short_national_address === 'string') shortField.value = draft.short_national_address;
      if (landmarkField && typeof draft.landmark === 'string') landmarkField.value = draft.landmark;
      if (dropPointField && typeof draft.drop_point === 'string') dropPointField.value = draft.drop_point;
      if (notesField && typeof draft.notes === 'string') notesField.value = draft.notes;
      if (draft.map_pin && Number.isFinite(draft.map_pin.lat) && Number.isFinite(draft.map_pin.lng)) {
        setMapPin(draft.map_pin.lat, draft.map_pin.lng, { centerAll: false, centerActiveMap: false });
        if (draft.map_pin_confirmed) confirmMapPin();
      }
    }
  }

  // --- Live delivery card (#406): server-coarsened ETA, stops and area only ---

  const LIVE_DELIVERY_POLL_MS = 60000;
  const LIVE_DELIVERY_STATUSES = new Set(['live', 'too_far', 'hidden', 'paused']);

  function readLiveDelivery(payload) {
    const tracking = payload && typeof payload === 'object' ? payload.tracking || payload : null;
    const live = tracking?.live_delivery;
    return live && typeof live === 'object' && LIVE_DELIVERY_STATUSES.has(live.status) ? live : null;
  }

  function isLiveDeliveryArea(area) {
    if (!area || typeof area !== 'object') return false;
    const { south, west, north, east } = area;
    return [south, west, north, east].every(Number.isFinite) && north > south && east > west;
  }

  function formatTrackingTimeRange(startAt, endAt, options = { hour: 'numeric', minute: '2-digit' }) {
    const start = new Date(startAt);
    const end = new Date(endAt);
    if (!startAt || !endAt || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return '';
    try {
      const formatter = new Intl.DateTimeFormat(root.lang || 'en', options);
      return formatter.formatRange(start, end);
    } catch {
      return '';
    }
  }

  function formatMinutesAgo(value) {
    const at = new Date(value).getTime();
    if (!value || !Number.isFinite(at)) return '';
    const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
    try {
      return new Intl.RelativeTimeFormat(root.lang || 'en', { numeric: 'auto' }).format(-minutes, 'minute');
    } catch {
      return '';
    }
  }

  function formatAreaDistance(area) {
    // The cell height is the grid size the tenant policy chose; 1 degree of latitude is about 111.32 km.
    const meters = Math.max(100, Math.round(((area.north - area.south) * 111320) / 100) * 100);
    return new Intl.NumberFormat(root.lang || 'en', { style: 'unit', unit: 'meter', maximumFractionDigits: 0 }).format(meters);
  }

  function setBdiText(el, text) {
    if (!el) return;
    const value = text || getText('track_not_available', root.lang || 'en') || '';
    // Same text, same node: an unchanged ETA must not re-announce in its live region.
    if (el.childNodes.length === 1 && el.firstChild.nodeName === 'BDI' && el.firstChild.textContent === value) return;
    const bdi = document.createElement('bdi');
    bdi.textContent = value;
    el.replaceChildren(bdi);
  }

  function fillTextWithBdi(el, template, token, value) {
    if (!el) return;
    const [before, after = ''] = String(template || '').split(`{${token}}`);
    const bdi = document.createElement('bdi');
    bdi.textContent = value;
    el.replaceChildren(before, bdi, after);
  }

  function renderLiveDeliveryStops(el, count) {
    if (!el) return;
    if (!Number.isFinite(count) || count < 0) {
      el.textContent = getText('track_not_available', root.lang || 'en') || '';
      return;
    }
    const ahead = Math.round(count);
    el.textContent = new Intl.NumberFormat(root.lang || 'en').format(ahead);
    if (ahead > 3) return;
    const row = document.createElement('span');
    row.className = 'track-courier-stops';
    row.setAttribute('aria-hidden', 'true');
    for (let i = 0; i <= ahead; i += 1) {
      const dot = document.createElement('span');
      if (i === ahead) dot.className = 'is-you';
      row.appendChild(dot);
    }
    el.appendChild(row);
  }

  function renderLiveDeliveryArea(area) {
    const L = getLeaflet();
    if (!L || !trackCourierMap) return;
    const bounds = [[area.south, area.west], [area.north, area.east]];
    const live = state.liveDelivery;
    if (!live.map) {
      live.map = L.map(trackCourierMap, {
        zoomControl: false,
        attributionControl: false,
        dragging: false,
        touchZoom: false,
        scrollWheelZoom: false,
        doubleClickZoom: false,
        boxZoom: false,
        keyboard: false,
      });
      L.tileLayer(mapRuntime.tileUrl, { maxZoom: mapRuntime.maxZoom }).addTo(live.map);
      live.rect = L.rectangle(bounds, { className: 'track-courier-area', interactive: false }).addTo(live.map);
      if (trackCourierAttrib) trackCourierAttrib.innerHTML = mapRuntime.tileAttribution;
    } else {
      live.rect.setBounds(bounds);
    }
    live.map.invalidateSize();
    live.map.fitBounds(bounds, { padding: [48, 48], maxZoom: 15, animate: false });
  }

  function renderLiveDeliveryCard() {
    if (!trackCourierCard) return;
    const lang = root.lang || 'en';
    const { view, data } = state.liveDelivery;
    trackCourierCard.hidden = view === 'none';
    if (view === 'none') return;

    const status = view === 'data' ? data.status : '';
    const showArea = status === 'live' && isLiveDeliveryArea(data.area) && Boolean(getLeaflet());
    trackCourierCard.setAttribute('aria-busy', String(view === 'loading'));
    if (trackCourierLock) trackCourierLock.textContent = getText(view === 'expired' ? 'track_masked_pill' : 'track_courier_lock', lang) || '';

    if (trackCourierFacts) trackCourierFacts.hidden = view !== 'data' && view !== 'loading';
    if (view === 'loading') {
      [trackCourierEta, trackCourierStops, trackCourierUpdated].forEach((el) => {
        if (!el) return;
        const skel = document.createElement('span');
        skel.className = 'track-courier-skel';
        el.replaceChildren(skel);
      });
    } else if (view === 'data') {
      setBdiText(trackCourierEta, formatTrackingTimeRange(data.eta_window_start_at, data.eta_window_end_at));
      renderLiveDeliveryStops(trackCourierStops, data.stops_ahead);
      setBdiText(trackCourierUpdated, formatMinutesAgo(data.updated_at));
    }

    if (trackCourierMapWrap) trackCourierMapWrap.hidden = !showArea;
    if (trackCourierPrivacy) trackCourierPrivacy.hidden = !showArea;
    if (showArea) {
      if (trackCourierMapFrame) {
        trackCourierMapFrame.setAttribute('aria-label', (getText('track_courier_map_aria', lang) || '').replace('{distance}', formatAreaDistance(data.area)));
      }
      renderLiveDeliveryArea(data.area);
    }

    let notice = '';
    if (view === 'data' && !showArea) notice = status === 'too_far' || status === 'paused' ? status : 'hidden';
    else if (view === 'error' || view === 'expired') notice = view;
    if (trackCourierNotice) trackCourierNotice.hidden = !notice;
    if (notice) {
      if (trackCourierNoticeTitle) trackCourierNoticeTitle.textContent = getText(`track_courier_${notice}_title`, lang) || '';
      if (notice === 'error') {
        const shipment = state.trackingPayload?.tracking?.shipment || {};
        const promised = formatTrackingTimeRange(shipment.promised_window_start_at, shipment.promised_window_end_at, {
          month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
        });
        if (promised) fillTextWithBdi(trackCourierNoticeText, getText('track_courier_error_text', lang), 'window', promised);
        else if (trackCourierNoticeText) trackCourierNoticeText.textContent = getText('track_courier_error_text_plain', lang) || '';
      } else if (trackCourierNoticeText) {
        trackCourierNoticeText.textContent = getText(`track_courier_${notice}_text`, lang) || '';
      }
    }

    if (trackCourierRetry) trackCourierRetry.hidden = view !== 'error';
    if (trackCourierReverify) trackCourierReverify.hidden = view !== 'expired';

    const showMeta = view === 'data' || view === 'error';
    if (trackCourierMeta) trackCourierMeta.hidden = !showMeta;
    if (showMeta) {
      let metaKey = '';
      if (showArea) metaKey = 'track_courier_meta_live';
      else if (status === 'paused') metaKey = 'track_courier_meta_paused';
      else if (view === 'data') metaKey = 'track_courier_meta_poll';
      if (metaKey === 'track_courier_meta_live') fillTextWithBdi(trackCourierMetaText, getText(metaKey, lang), 'distance', formatAreaDistance(data.area));
      else if (trackCourierMetaText) trackCourierMetaText.textContent = metaKey ? getText(metaKey, lang) || '' : '';
      let liveStatus = 'offline';
      if (view === 'data') liveStatus = showArea || status === 'too_far' ? 'live' : status === 'paused' ? 'paused' : 'hidden';
      if (trackCourierStatus) trackCourierStatus.dataset.status = liveStatus;
      if (trackCourierStatusText) {
        const text = getText(`track_courier_status_${liveStatus}`, lang) || '';
        if (trackCourierStatusText.textContent !== text) trackCourierStatusText.textContent = text;
      }
    }

    if (trackCourierFormStatus) {
      setFormStatus(
        trackCourierFormStatus,
        view === 'loading' ? 'track_courier_loading' : view === 'error' ? 'track_courier_error_status' : '',
        view === 'error' ? 'error' : undefined
      );
    }
  }

  function setLiveDeliveryView(view, data = null) {
    state.liveDelivery.view = view;
    state.liveDelivery.data = data;
    renderLiveDeliveryCard();
  }

  function scheduleLiveDeliveryPoll(delay = LIVE_DELIVERY_POLL_MS) {
    window.clearTimeout(state.liveDelivery.timer);
    state.liveDelivery.timer = null;
    if (state.trackingStage !== 'results' || !state.trackingSessionToken) return;
    if (document.visibilityState === 'hidden') return;
    state.liveDelivery.timer = window.setTimeout(fetchLiveDelivery, Math.max(0, delay));
  }

  function applyLiveDelivery(payload) {
    const live = readLiveDelivery(payload);
    setLiveDeliveryView(live ? 'data' : 'none', live);
    scheduleLiveDeliveryPoll();
  }

  function startLiveDelivery(payload) {
    const tracking = payload && typeof payload === 'object' ? payload.tracking || payload : null;
    const status = String(tracking?.shipment?.status || '').trim().toLowerCase();
    // live_delivery is null outside out-for-delivery, so other statuses need no session fetch.
    if (status !== 'out_for_delivery') {
      setLiveDeliveryView('none');
      return;
    }
    setLiveDeliveryView('loading');
    fetchLiveDelivery();
  }

  function stopLiveDelivery() {
    window.clearTimeout(state.liveDelivery.timer);
    state.liveDelivery.timer = null;
    state.liveDelivery.lastFetchAt = 0;
    setLiveDeliveryView('none');
  }

  async function fetchLiveDelivery() {
    window.clearTimeout(state.liveDelivery.timer);
    state.liveDelivery.timer = null;
    const token = state.trackingSessionToken;
    if (!token || state.trackingStage !== 'results') return;
    const request = beginTrackingRequest('live');
    state.liveDelivery.lastFetchAt = Date.now();
    try {
      const { response, data } = await postTracking('session', { session_token: token }, request.controller);
      if (!isCurrentTrackingRequest(request)) return;
      if (!response.ok || !data || data.ok === false) {
        if (data?.error?.code === 'invalid_session') {
          saveTrackingSession('');
          setLiveDeliveryView('expired');
        } else {
          setLiveDeliveryView('error', state.liveDelivery.data);
        }
        return;
      }
      const live = readLiveDelivery(data);
      setLiveDeliveryView(live ? 'data' : 'none', live);
    } catch {
      if (!isCurrentTrackingRequest(request)) return;
      setLiveDeliveryView('error', state.liveDelivery.data);
    } finally {
      if (finishTrackingRequest(request)) scheduleLiveDeliveryPoll();
    }
  }

  function handleLiveDeliveryVisibility() {
    if (document.visibilityState === 'hidden') {
      window.clearTimeout(state.liveDelivery.timer);
      state.liveDelivery.timer = null;
      return;
    }
    if (state.liveDelivery.view === 'expired') return;
    scheduleLiveDeliveryPoll(LIVE_DELIVERY_POLL_MS - (Date.now() - state.liveDelivery.lastFetchAt));
  }

  // --- Proof of delivery (#407): short-lived signed file links, fetched only for a verified session ---

  const POD_KINDS = new Set(['photo', 'signature']);

  function readProofCompletion(payload) {
    const tracking = payload && typeof payload === 'object' ? payload.tracking || payload : null;
    const completion = tracking?.shipment?.delivery_completion;
    return completion && typeof completion === 'object' ? completion : null;
  }

  function isProofPartial(payload) {
    const completion = readProofCompletion(payload);
    return completion?.completion_kind === 'partial' && Number(completion.delivered_box_count) > 0;
  }

  function shouldLoadProof(payload) {
    const tracking = payload && typeof payload === 'object' ? payload.tracking || payload : null;
    const status = String(tracking?.shipment?.status || '').trim().toLowerCase();
    return status === 'delivered' || isProofPartial(payload);
  }

  function formatProofTime(value, options = { hour: 'numeric', minute: '2-digit' }) {
    const at = new Date(value);
    if (!value || Number.isNaN(at.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(root.lang || 'en', options).format(at);
    } catch {
      return '';
    }
  }

  function proofFileUrl(url) {
    try {
      const base = new URL(resolveTrackingEndpoint(), window.location.href);
      const target = new URL(String(url || ''), base);
      // The session token is sent only to the tracking API's own origin.
      return target.origin === base.origin && /^https?:$/.test(target.protocol) ? target.href : '';
    } catch {
      return '';
    }
  }

  async function fetchProofFile(artifact, token, controller) {
    const href = proofFileUrl(artifact.url);
    if (!href) return '';
    try {
      const response = await fetch(href, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        headers: withPublicEdgeHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ session_token: token }),
        signal: controller.signal,
      });
      if (!response.ok) return '';
      const blob = await response.blob();
      return /^image\//.test(blob.type) ? URL.createObjectURL(blob) : '';
    } catch {
      return '';
    }
  }

  function revokeProofItems(items) {
    items.forEach((item) => {
      if (item.src) URL.revokeObjectURL(item.src);
    });
  }

  function setProofView(view, { proof = null, items = [] } = {}) {
    revokeProofItems(state.proof.items);
    state.proof.view = view;
    state.proof.data = proof;
    state.proof.items = items;
    renderProofCard();
  }

  function resetProof() {
    invalidateTrackingRequests(['proof']);
    closeProofDialog({ restoreFocus: false });
    setProofView('none');
  }

  async function loadProof(payload = state.trackingPayload) {
    closeProofDialog({ restoreFocus: false });
    const token = state.trackingSessionToken;
    if (!token || state.trackingStage !== 'results' || !shouldLoadProof(payload)) {
      invalidateTrackingRequests(['proof']);
      setProofView('none');
      return;
    }
    const request = beginTrackingRequest('proof');
    setProofView('loading');
    try {
      const timeoutId = window.setTimeout(() => request.controller.abort(), PUBLIC_REQUEST_TIMEOUT_MS);
      try {
        const { response, data } = await postTracking('proof', { session_token: token }, request.controller);
        if (!isCurrentTrackingRequest(request)) return;
        if (!response.ok || !data || data.ok === false) {
          const code = data?.error?.code;
          if (code === 'invalid_session') {
            saveTrackingSession('');
            setProofView('session');
          } else {
            setProofView(code === 'proof_unavailable' ? 'unavailable' : 'error');
          }
          return;
        }
        const proof = data.proof && typeof data.proof === 'object' ? data.proof : {};
        const artifacts = (Array.isArray(proof.artifacts) ? proof.artifacts : [])
          .filter((artifact) => artifact && POD_KINDS.has(artifact.kind));
        if (proof.state === 'expired') {
          setProofView('expired');
          return;
        }
        // One tile per artifact the policy left in; with none, the proof section is not rendered.
        if (proof.state !== 'available' || !artifacts.length) {
          setProofView('unavailable');
          return;
        }
        const items = await Promise.all(artifacts.map(async (artifact) => ({
          kind: artifact.kind,
          captured_at: artifact.captured_at,
          src: await fetchProofFile(artifact, token, request.controller),
        })));
        if (!isCurrentTrackingRequest(request)) {
          revokeProofItems(items);
          return;
        }
        setProofView(items.every((item) => item.src) ? 'ready' : 'error', { proof, items });
      } finally {
        window.clearTimeout(timeoutId);
      }
    } catch {
      if (isCurrentTrackingRequest(request)) setProofView('error');
    } finally {
      finishTrackingRequest(request);
    }
  }

  function renderProofTile(item, index) {
    const lang = root.lang || 'en';
    const isPhoto = item.kind === 'photo';
    const time = formatProofTime(item.captured_at);
    const thumb = document.createElement(item.src ? 'button' : 'div');
    thumb.className = 'pod-thumb';
    const tile = document.createElement('span');
    tile.className = isPhoto ? 'pod-tile' : 'pod-tile is-signature';
    if (item.src) {
      thumb.type = 'button';
      thumb.dataset.trackProofIndex = String(index);
      thumb.setAttribute('aria-haspopup', 'dialog');
      thumb.setAttribute('aria-label', isPhoto
        ? (time ? getText('track_pod_open_photo', lang).replace('{time}', time) : getText('track_pod_open_photo_plain', lang))
        : getText('track_pod_open_signature', lang));
      const img = document.createElement('img');
      img.src = item.src;
      img.alt = '';
      img.setAttribute('aria-hidden', 'true');
      tile.append(img);
    } else {
      const missing = document.createElement('span');
      missing.className = 'pod-missing';
      const title = document.createElement('strong');
      title.textContent = getText(isPhoto ? 'track_pod_photo_missing' : 'track_pod_signature_missing', lang);
      missing.append(title, getText('track_pod_missing_hint', lang));
      tile.append(missing);
    }
    const name = document.createElement('strong');
    name.textContent = getText(isPhoto ? 'track_pod_photo' : 'track_pod_signature', lang);
    const caption = document.createElement('span');
    const recipient = String(state.proof.data?.recipient_name || '').trim();
    if (isPhoto && time) fillTextWithBdi(caption, getText('track_pod_photo_caption', lang), 'time', time);
    else if (isPhoto) caption.textContent = getText('track_pod_photo_caption_plain', lang);
    else if (recipient) fillTextWithBdi(caption, getText('track_pod_signature_caption', lang), 'name', recipient);
    else caption.textContent = getText('track_pod_signature_caption_plain', lang);
    thumb.append(tile, name, caption);
    return thumb;
  }

  function renderProofCard() {
    if (!trackProofCard) return;
    const lang = root.lang || 'en';
    const { view, items } = state.proof;
    const notices = {
      expired: ['track_pod_expired_title', 'track_pod_expired_text'],
      session: ['track_pod_session_title', 'track_pod_session_text'],
    };
    trackProofCard.hidden = !['loading', 'ready', 'error', 'expired', 'session'].includes(view);
    if (trackProofPlain) trackProofPlain.hidden = view !== 'unavailable';

    const completion = readProofCompletion(state.trackingPayload);
    const partial = isProofPartial(state.trackingPayload) && Number(completion.box_count) > 0;
    if (trackProofLock) {
      if (partial) {
        const number = new Intl.NumberFormat(lang);
        trackProofLock.textContent = getText('track_pod_boxes', lang)
          .replace('{delivered}', number.format(Number(completion.delivered_box_count)))
          .replace('{total}', number.format(Number(completion.box_count)));
      } else {
        trackProofLock.textContent = getText('track_masked_pill', lang);
      }
    }

    if (trackProofGrid) {
      if (view === 'loading') {
        const skeletons = [0, 1].map(() => {
          const skel = document.createElement('span');
          skel.className = 'track-courier-skel pod-skel';
          skel.setAttribute('aria-hidden', 'true');
          return skel;
        });
        trackProofGrid.replaceChildren(...skeletons);
      } else {
        trackProofGrid.replaceChildren(...items.map(renderProofTile));
      }
    }

    const notice = notices[view];
    if (trackProofNotice) trackProofNotice.hidden = !notice;
    if (notice && trackProofNoticeTitle) trackProofNoticeTitle.textContent = getText(notice[0], lang);
    if (notice && trackProofNoticeText) trackProofNoticeText.textContent = getText(notice[1], lang);

    const until = items.length ? formatProofTime(state.proof.data?.available_until, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    }) : '';
    if (trackProofMeta) trackProofMeta.hidden = !until;
    if (until) fillTextWithBdi(trackProofMeta, getText('track_pod_available_until', lang), 'time', until);
    if (trackProofPartial) trackProofPartial.hidden = !(partial && items.length);

    if (trackProofStatus) {
      const key = view === 'loading' ? 'track_pod_loading' : view === 'error' ? 'track_pod_error_status' : '';
      trackProofStatus.textContent = key ? getText(key, lang) : '';
      trackProofStatus.classList.toggle('is-error', view === 'error');
    }
    if (trackProofReload) trackProofReload.hidden = view !== 'error';
    if (trackProofReverify) trackProofReverify.hidden = view !== 'session';
    if (trackProofOverlay && !trackProofOverlay.hidden) renderProofDialog();
  }

  function viewableProofItems() {
    return state.proof.items.map((item, index) => ({ ...item, index })).filter((item) => item.src);
  }

  function renderProofDialog() {
    const lang = root.lang || 'en';
    const viewable = viewableProofItems();
    const position = viewable.findIndex((item) => item.index === state.proof.dialogIndex);
    const item = viewable[position];
    if (!item) {
      closeProofDialog({ restoreFocus: false });
      return;
    }
    const isPhoto = item.kind === 'photo';
    const time = formatProofTime(item.captured_at);
    if (trackProofDialogTitle) trackProofDialogTitle.textContent = getText(isPhoto ? 'track_pod_photo' : 'track_pod_signature', lang);
    if (trackProofDialogCopy) {
      trackProofDialogCopy.textContent = getText(isPhoto ? 'track_pod_photo_dialog_copy' : 'track_pod_signature_dialog_copy', lang);
    }
    if (trackProofDialogTile) trackProofDialogTile.classList.toggle('is-signature', !isPhoto);
    if (trackProofDialogImage) {
      trackProofDialogImage.src = item.src;
      trackProofDialogImage.alt = isPhoto
        ? (time ? getText('track_pod_photo_alt', lang).replace('{time}', time) : getText('track_pod_photo_alt_plain', lang))
        : getText('track_pod_signature_alt', lang);
    }
    if (trackProofDialogMeta) {
      const number = new Intl.NumberFormat(lang);
      const count = getText('track_pod_position', lang)
        .replace('{index}', number.format(position + 1))
        .replace('{total}', number.format(viewable.length));
      const bdi = document.createElement('bdi');
      bdi.textContent = formatProofTime(item.captured_at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      trackProofDialogMeta.replaceChildren(...(bdi.textContent ? [bdi, ' · '] : []), count);
    }
    if (trackProofNext) trackProofNext.hidden = viewable.length < 2;
  }

  function openProofDialog(index) {
    if (!trackProofOverlay || !state.proof.items[index]?.src) return;
    state.proof.dialogIndex = index;
    trackProofOverlay.hidden = false;
    document.body.classList.add('track-map-overlay-open');
    renderProofDialog();
    if (trackProofClose) trackProofClose.focus();
  }

  function closeProofDialog({ restoreFocus = true } = {}) {
    if (!trackProofOverlay || trackProofOverlay.hidden) return;
    trackProofOverlay.hidden = true;
    if (trackProofDialogImage) trackProofDialogImage.removeAttribute('src');
    if (!trackMapOverlay || trackMapOverlay.hidden) document.body.classList.remove('track-map-overlay-open');
    // Tiles are re-rendered on a language change, so focus returns to the tile by index.
    const tile = trackProofGrid?.querySelector(`[data-track-proof-index="${state.proof.dialogIndex}"]`);
    if (restoreFocus && tile) tile.focus();
  }

  function showNextProof() {
    const viewable = viewableProofItems();
    const position = viewable.findIndex((item) => item.index === state.proof.dialogIndex);
    const next = viewable[(position + 1) % viewable.length];
    if (!next) return;
    state.proof.dialogIndex = next.index;
    renderProofDialog();
  }

  function handleProofDialogKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeProofDialog();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [trackProofClose, trackProofNext].filter((el) => el && !el.hidden);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (!focusable.includes(active) || (event.shiftKey ? active === first : active === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  // --- Delivery options card (#410): home delivery, branch pickup, safe place ---

  const OPTION_CHOICES = ['home_delivery', 'branch_pickup', 'safe_place'];
  const OPTION_PLACES = ['reception', 'neighbour', 'other'];
  // The server decides eligibility from the tenant policy (allowed statuses included); the page only skips non-delivery services.
  function shouldLoadOptions(payload) {
    const shipment = (payload?.tracking || payload)?.shipment || {};
    return shipment.service_type === 'delivery';
  }

  function otherTrackingChangesOpen() {
    const actions = (state.trackingPayload?.tracking || state.trackingPayload)?.actions || {};
    return actions.reschedule?.enabled === true || actions.location_change?.enabled === true;
  }

  function setOptionView(view) {
    state.options.view = view;
    renderOptionCard();
  }

  function buildOptionRadios(fieldset, name, keys, withHint) {
    if (!fieldset) return;
    const lang = root.lang || 'en';
    fieldset.querySelectorAll('label.choice').forEach((label) => label.remove());
    keys.forEach((key) => {
      const label = document.createElement('label');
      label.className = 'choice';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = name;
      input.value = key;
      input.required = true;
      const text = document.createElement('span');
      const title = document.createElement('span');
      const titleKey = name === 'place' ? `track_option_place_${key}` : `track_option_${key}`;
      title.dataset.i18n = titleKey;
      title.textContent = getText(titleKey, lang) || '';
      text.appendChild(title);
      if (withHint) {
        const hint = document.createElement('small');
        hint.dataset.i18n = `${titleKey}_hint`;
        hint.textContent = getText(`${titleKey}_hint`, lang) || '';
        text.appendChild(hint);
      }
      label.append(input, text);
      fieldset.appendChild(label);
    });
  }

  function applyOptions(options) {
    const choices = (Array.isArray(options.choices) ? options.choices : []).filter((key) => OPTION_CHOICES.includes(key));
    const branches = (Array.isArray(options.branches) ? options.branches : [])
      .filter((branch) => branch && branch.id != null && typeof branch.name === 'string' && branch.name.trim());
    const places = (Array.isArray(options.safe_place?.places) ? options.safe_place.places : [])
      .filter((key) => OPTION_PLACES.includes(key));
    if (options.changes_open !== true || !choices.length) {
      setOptionView(otherTrackingChangesOpen() ? 'none' : 'closed');
      return;
    }
    const noBranches = choices.includes('branch_pickup') && !branches.length;
    const shown = choices.filter((key) => (key !== 'branch_pickup' || branches.length) && (key !== 'safe_place' || places.length));
    state.options.data = { branches, consentCopy: options.safe_place?.consent_copy ?? null, noBranches };
    // Home alone is only a choice when it switches back from another option.
    if (!shown.length || (shown.length === 1 && choices.length > 1)) {
      setOptionView(noBranches ? 'empty' : 'none');
      return;
    }
    if (trackOptionForm) trackOptionForm.reset();
    buildOptionRadios(trackOptionChoices, 'option', shown, true);
    buildOptionRadios(trackOptionPlaces, 'place', places, false);
    clearOptionConsentError();
    syncOptionSections();
    setOptionView('ready');
  }

  function checkedOptionValue(name) {
    const checked = trackOptionForm ? trackOptionForm.querySelector(`input[name="${name}"]:checked`) : null;
    return checked ? checked.value : '';
  }

  function syncOptionSections() {
    const option = checkedOptionValue('option');
    const showBranch = option === 'branch_pickup';
    const showPlace = option === 'safe_place';
    const showOther = showPlace && checkedOptionValue('place') === 'other';
    // Hidden controls are disabled so they neither block validation nor reach the payload.
    if (trackOptionBranch) trackOptionBranch.hidden = !showBranch;
    if (trackOptionBranchSelect) trackOptionBranchSelect.disabled = !showBranch;
    if (trackOptionPlace) trackOptionPlace.hidden = !showPlace;
    if (trackOptionPlaces) trackOptionPlaces.disabled = !showPlace;
    if (trackOptionConsent) trackOptionConsent.disabled = !showPlace;
    if (trackOptionOther) trackOptionOther.hidden = !showOther;
    if (trackOptionInstruction) trackOptionInstruction.disabled = !showOther;
  }

  function formatBranchDistance(km) {
    if (typeof km !== 'number' || !Number.isFinite(km)) return '';
    try {
      return new Intl.NumberFormat(root.lang || 'en', { style: 'unit', unit: 'kilometer', maximumFractionDigits: 1 }).format(km);
    } catch {
      return '';
    }
  }

  function wallClock(value) {
    const match = /^(\d{1,2}):(\d{2})/.exec(String(value || '').trim());
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
    return new Date(Date.UTC(2026, 0, 1, Number(match[1]), Number(match[2])));
  }

  function formatBranchHours(hours) {
    // Opening hours are branch wall-clock times: format them in UTC so the viewer's zone cannot shift them.
    const start = wallClock(hours?.opens_at);
    const end = wallClock(hours?.closes_at);
    if (!start || !end || end <= start) return '';
    return formatTrackingTimeRange(start.toISOString(), end.toISOString(), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  }

  function formatBranchAddress(address) {
    if (!address || typeof address !== 'object') return '';
    if (typeof address.formatted === 'string' && address.formatted.trim()) return address.formatted.trim();
    const parts = [address.line1 || address.street, address.district, address.city]
      .filter((part) => typeof part === 'string' && part.trim())
      .map((part) => part.trim());
    try {
      return new Intl.ListFormat(root.lang || 'en', { style: 'short', type: 'unit' }).format(parts);
    } catch {
      return parts.join(', ');
    }
  }

  function renderOptionBranches() {
    const data = state.options.data;
    if (!trackOptionBranchSelect || !data) return;
    const lang = root.lang || 'en';
    const selected = trackOptionBranchSelect.value;
    trackOptionBranchSelect.replaceChildren(...data.branches.map((branch) => {
      const option = document.createElement('option');
      option.value = String(branch.id);
      const name = branch.name.trim();
      const distance = formatBranchDistance(branch.distance_km);
      option.textContent = distance
        ? (getText('track_option_branch_option', lang) || '').replace('{name}', name).replace('{distance}', distance)
        : name;
      return option;
    }));
    if (selected && data.branches.some((branch) => String(branch.id) === selected)) trackOptionBranchSelect.value = selected;

    if (!trackOptionBranchDetail) return;
    const branch = data.branches.find((item) => String(item.id) === trackOptionBranchSelect.value) || data.branches[0];
    const name = document.createElement('strong');
    name.textContent = branch ? branch.name.trim() : '';
    const parts = [name];
    const address = formatBranchAddress(branch?.address);
    if (address) {
      const line = document.createElement('span');
      const bdi = document.createElement('bdi');
      bdi.textContent = address;
      line.appendChild(bdi);
      parts.push(line);
    }
    const hours = formatBranchHours(branch?.opening_hours);
    if (hours) {
      const line = document.createElement('span');
      fillTextWithBdi(line, getText('track_option_branch_hours', lang), 'hours', hours);
      parts.push(line);
    }
    const note = document.createElement('span');
    note.textContent = getText('track_option_branch_id_note', lang) || '';
    parts.push(note);
    trackOptionBranchDetail.replaceChildren(...parts);
  }

  function renderOptionCounter() {
    if (!trackOptionCounter) return;
    const count = trackOptionInstruction ? trackOptionInstruction.value.length : 0;
    const lang = root.lang || 'en';
    trackOptionCounter.textContent = (getText('track_option_other_counter', lang) || '')
      .replace('{count}', new Intl.NumberFormat(lang).format(count));
  }

  function resolveOptionConsentCopy() {
    const lang = root.lang || 'en';
    const copy = state.options.data?.consentCopy;
    if (typeof copy === 'string' && copy.trim()) return copy.trim();
    if (copy && typeof copy === 'object') {
      const localized = copy[lang] ?? copy.en;
      if (typeof localized === 'string' && localized.trim()) return localized.trim();
    }
    return getText('track_option_consent_default', lang) || '';
  }

  function clearOptionConsentError() {
    if (trackOptionConsent) {
      trackOptionConsent.removeAttribute('aria-invalid');
      trackOptionConsent.removeAttribute('aria-describedby');
    }
    if (trackOptionStatus && trackOptionStatus.getAttribute('role') === 'alert') {
      trackOptionStatus.removeAttribute('role');
      trackOptionStatus.setAttribute('aria-live', 'polite');
      setFormStatus(trackOptionStatus, '');
    }
  }

  function validateOptionConsent() {
    if (checkedOptionValue('option') !== 'safe_place' || trackOptionConsent?.checked) {
      clearOptionConsentError();
      return true;
    }
    // The button stays enabled; a missing consent is explained here and tied to the checkbox.
    setFormStatus(trackOptionStatus, 'track_option_consent_required', 'error');
    trackOptionStatus.setAttribute('role', 'alert');
    trackOptionStatus.removeAttribute('aria-live');
    trackOptionConsent.setAttribute('aria-invalid', 'true');
    trackOptionConsent.setAttribute('aria-describedby', trackOptionStatus.id);
    trackOptionConsent.focus();
    return false;
  }

  function buildOptionPayload() {
    const fd = new FormData(trackOptionForm);
    const option = String(fd.get('option') || '');
    if (option === 'branch_pickup') return { option, branch_id: String(fd.get('branch_id') || '') };
    if (option !== 'safe_place') return { option };
    const place = String(fd.get('place') || '');
    return {
      option,
      place,
      ...(place === 'other' ? { instruction: String(fd.get('instruction') || '').trim() } : {}),
      consent: Boolean(trackOptionConsent?.checked),
    };
  }

  function renderOptionCard() {
    if (!trackOption) return;
    const lang = root.lang || 'en';
    const { view, data } = state.options;
    trackOption.hidden = view === 'none';
    if (view === 'loading') trackOption.setAttribute('aria-busy', 'true');
    else trackOption.removeAttribute('aria-busy');
    if (trackOptionLoading) trackOptionLoading.hidden = view !== 'loading';
    if (trackOptionForm) trackOptionForm.hidden = view !== 'ready';

    const noticeKey = view === 'closed'
      ? 'track_option_closed'
      : (view === 'empty' || (view === 'ready' && data?.noBranches)) ? 'track_option_no_branches' : '';
    if (trackOptionNotice) trackOptionNotice.hidden = !noticeKey;
    if (trackOptionNoticeTitle) trackOptionNoticeTitle.textContent = noticeKey ? getText(`${noticeKey}_title`, lang) || '' : '';
    if (trackOptionNoticeText) trackOptionNoticeText.textContent = noticeKey ? getText(`${noticeKey}_text`, lang) || '' : '';

    if (view !== 'ready') return;
    renderOptionBranches();
    renderOptionCounter();
    if (trackOptionConsentText) trackOptionConsentText.textContent = resolveOptionConsentCopy();
  }

  function resetOptions() {
    invalidateTrackingRequests(['options']);
    if (trackOptionForm) trackOptionForm.reset();
    clearOptionConsentError();
    setFormStatus(trackOptionStatus, '');
    state.options.data = null;
    setOptionView('none');
  }

  async function loadOptions(payload = state.trackingPayload) {
    const token = state.trackingSessionToken;
    if (!token || state.trackingStage !== 'results' || !shouldLoadOptions(payload)) {
      invalidateTrackingRequests(['options']);
      setOptionView('none');
      return;
    }
    const request = beginTrackingRequest('options');
    setOptionView('loading');
    try {
      const { response, data } = await postTracking('options', { session_token: token }, request.controller);
      if (!isCurrentTrackingRequest(request)) return;
      const options = data?.delivery_options;
      if (!response.ok || !data || data.ok === false || !options || typeof options !== 'object') {
        // A failed load hides the card without side effects; an expired session shows on the next action.
        setOptionView(data?.error?.code === 'changes_closed' && !otherTrackingChangesOpen() ? 'closed' : 'none');
        return;
      }
      applyOptions(options);
    } catch {
      if (isCurrentTrackingRequest(request)) setOptionView('none');
    } finally {
      finishTrackingRequest(request);
    }
  }

  // --- Post-delivery feedback card (#408): one 1-5 star rating with an optional comment ---

  const FEEDBACK_MAX_RATING = 5;
  const FEEDBACK_COMMENT_MAX = 1000;

  function readFeedbackSubmitted(value) {
    if (!value || typeof value !== 'object') return null;
    const rating = Number(value.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > FEEDBACK_MAX_RATING) return null;
    const comment = typeof value.comment === 'string' && value.comment.trim() ? value.comment.trim() : null;
    return { rating, comment, submitted_at: value.submitted_at || null };
  }

  // The server decides eligibility: `can_submit` is true only for a delivered shipment without a rating.
  function applyFeedback(payload) {
    const feedback = (payload?.tracking || payload)?.feedback;
    const submitted = readFeedbackSubmitted(feedback?.submitted);
    invalidateTrackingRequests(['feedback']);
    if (trackFeedbackBody) trackFeedbackBody.reset();
    setFormStatus(trackFeedbackStatus, '');
    state.feedback.submitted = submitted;
    if (submitted) setFeedbackView('done');
    else setFeedbackView(feedback?.can_submit === true && state.trackingSessionToken ? 'ready' : 'none');
  }

  function setFeedbackView(view) {
    state.feedback.view = view;
    renderFeedbackCard();
  }

  function formatFeedbackNumber(value) {
    try {
      return new Intl.NumberFormat(root.lang || 'en').format(value);
    } catch {
      return String(value);
    }
  }

  function formatFeedbackTime(value) {
    const at = new Date(value);
    if (!value || Number.isNaN(at.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(root.lang || 'en', {
        year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      }).format(at);
    } catch {
      return '';
    }
  }

  function feedbackStarLabel(rating) {
    return (getText(`track_feedback_star_${rating}`, root.lang || 'en') || '').replace('{count}', formatFeedbackNumber(rating));
  }

  function checkedFeedbackRating() {
    const checked = trackFeedbackForm ? trackFeedbackForm.querySelector('input[name="rating"]:checked') : null;
    return checked ? Number(checked.value) : 0;
  }

  function renderFeedbackStars() {
    if (!trackFeedbackStars) return;
    if (!trackFeedbackStars.querySelector('input[name="rating"]')) {
      for (let rating = 1; rating <= FEEDBACK_MAX_RATING; rating += 1) {
        const label = document.createElement('label');
        label.className = 'track-feedback-star';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'rating';
        input.value = String(rating);
        const glyph = document.createElement('span');
        glyph.setAttribute('aria-hidden', 'true');
        label.append(input, glyph);
        trackFeedbackStars.appendChild(label);
      }
    }
    // Filled and outlined glyphs differ in shape as well as colour, so the choice never relies on colour alone.
    const selected = checkedFeedbackRating();
    trackFeedbackStars.querySelectorAll('input[name="rating"]').forEach((input) => {
      const rating = Number(input.value);
      const filled = rating <= selected;
      input.setAttribute('aria-label', feedbackStarLabel(rating));
      input.parentElement.classList.toggle('is-filled', filled);
      input.nextElementSibling.textContent = filled ? '★' : '☆';
    });
    if (trackFeedbackChoice) {
      trackFeedbackChoice.hidden = !selected;
      trackFeedbackChoice.textContent = selected ? feedbackStarLabel(selected) : '';
    }
  }

  function renderFeedbackCounter() {
    if (!trackFeedbackCounter) return;
    const count = trackFeedbackComment ? trackFeedbackComment.value.length : 0;
    trackFeedbackCounter.textContent = (getText('track_feedback_counter', root.lang || 'en') || '')
      .replace('{count}', formatFeedbackNumber(count))
      .replace('{max}', formatFeedbackNumber(FEEDBACK_COMMENT_MAX));
  }

  function renderFeedbackDone() {
    const submitted = state.feedback.submitted;
    if (!submitted) return;
    const lang = root.lang || 'en';
    if (trackFeedbackDoneGlyphs) {
      trackFeedbackDoneGlyphs.textContent = '★'.repeat(submitted.rating) + '☆'.repeat(FEEDBACK_MAX_RATING - submitted.rating);
    }
    if (trackFeedbackDoneRating) {
      trackFeedbackDoneRating.textContent = (getText('track_feedback_done_value', lang) || '')
        .replace('{rating}', formatFeedbackNumber(submitted.rating))
        .replace('{max}', formatFeedbackNumber(FEEDBACK_MAX_RATING));
    }
    if (trackFeedbackDoneCommentRow) trackFeedbackDoneCommentRow.hidden = !submitted.comment;
    if (trackFeedbackDoneComment) {
      const bdi = document.createElement('bdi');
      bdi.textContent = submitted.comment || '';
      trackFeedbackDoneComment.replaceChildren(bdi);
    }
    const time = formatFeedbackTime(submitted.submitted_at);
    if (trackFeedbackDoneTimeRow) trackFeedbackDoneTimeRow.hidden = !time;
    if (trackFeedbackDoneTime) setBdiText(trackFeedbackDoneTime, time);
  }

  function renderFeedbackCard() {
    if (!trackFeedback) return;
    const lang = root.lang || 'en';
    const { view } = state.feedback;
    trackFeedback.hidden = view === 'none';
    if (trackFeedbackForm) trackFeedbackForm.hidden = view !== 'ready';
    if (trackFeedbackDone) trackFeedbackDone.hidden = view !== 'done';
    const titleKey = view === 'done' ? 'track_feedback_done_title' : 'track_feedback_title';
    if (trackFeedbackTitle) {
      trackFeedbackTitle.dataset.i18n = titleKey;
      trackFeedbackTitle.textContent = getText(titleKey, lang) || '';
    }
    const noticeKey = { already: 'track_feedback_already', closed: 'track_feedback_closed' }[view] || '';
    if (trackFeedbackNotice) trackFeedbackNotice.hidden = !noticeKey;
    if (trackFeedbackNoticeTitle) trackFeedbackNoticeTitle.textContent = noticeKey ? getText(`${noticeKey}_title`, lang) || '' : '';
    if (trackFeedbackNoticeText) trackFeedbackNoticeText.textContent = noticeKey ? getText(`${noticeKey}_text`, lang) || '' : '';
    if (view === 'ready') {
      renderFeedbackStars();
      renderFeedbackCounter();
    }
    if (view === 'done') renderFeedbackDone();
  }

  function resetFeedback() {
    invalidateTrackingRequests(['feedback']);
    if (trackFeedbackBody) trackFeedbackBody.reset();
    setFormStatus(trackFeedbackStatus, '');
    state.feedback.submitted = null;
    setFeedbackView('none');
  }

  function resolveFeedbackErrorKey(code) {
    if (code === 'invalid_request') return 'track_feedback_status_invalid';
    return resolveTrackingErrorKey(code);
  }

  async function submitFeedback() {
    if (!trackFeedbackForm || state.feedback.view !== 'ready' || state.trackingRequestInFlight.feedback) return;
    const rating = checkedFeedbackRating();
    const comment = String(trackFeedbackComment?.value || '').trim();
    if (!rating) {
      setFormStatus(trackFeedbackStatus, 'track_feedback_rating_required', 'error');
      trackFeedbackStars?.querySelector('input[name="rating"]')?.focus();
      return;
    }
    if (comment.length > FEEDBACK_COMMENT_MAX) {
      setFormStatus(trackFeedbackStatus, 'track_feedback_comment_too_long', 'error');
      trackFeedbackComment?.focus();
      return;
    }
    if (!state.trackingSessionToken) {
      setFormStatus(trackFeedbackStatus, 'track_status_invalid_session', 'error');
      return;
    }

    const wasSubmitDisabled = Boolean(trackFeedbackSubmit?.disabled);
    const wasLangToggleDisabled = Boolean(langToggle?.disabled);
    const releaseControls = lockMutableControls([trackFeedbackForm]);
    const request = beginTrackingRequest('feedback', {
      release: () => {
        state.trackingRequestInFlight.feedback = false;
        releaseControls();
        if (trackFeedbackSubmit) trackFeedbackSubmit.disabled = wasSubmitDisabled;
        if (langToggle) langToggle.disabled = wasLangToggleDisabled;
      },
      statusEl: trackFeedbackStatus,
    });
    state.trackingRequestInFlight.feedback = true;
    if (trackFeedbackSubmit) trackFeedbackSubmit.disabled = true;
    if (langToggle) langToggle.disabled = true;
    claimTrackingRequestLoadingStatus(request);
    try {
      const { response, data } = await postTracking('feedback', {
        session_token: state.trackingSessionToken,
        rating,
        comment: comment || null,
      }, request.controller);
      if (!isCurrentTrackingRequest(request)) return;
      if (!response.ok || !data || data.ok === false) {
        const code = data?.error?.code;
        if (code === 'invalid_session') {
          finishTrackingRequest(request);
          saveTrackingSession('');
          resetTrackingFlow({ clearReference: false });
          setFormStatus(trackLookupStatus, 'track_status_invalid_session', 'error');
          return;
        }
        if (code === 'already_submitted' || code === 'not_delivered') {
          // The notice sits inside the card's one status region, so revealing it is the announcement.
          setOwnedTrackingRequestStatus(request, '');
          setFeedbackView(code === 'already_submitted' ? 'already' : 'closed');
          trackFeedbackTitle?.focus();
          return;
        }
        setOwnedTrackingRequestStatus(request, resolveFeedbackErrorKey(code), 'error');
        return;
      }
      const submitted = readFeedbackSubmitted({ rating: data.rating ?? rating, comment, submitted_at: data.created_at });
      state.feedback.submitted = submitted;
      const tracking = state.trackingPayload?.tracking || state.trackingPayload;
      if (tracking && typeof tracking === 'object') tracking.feedback = { can_submit: false, submitted };
      setFeedbackView(submitted ? 'done' : 'already');
      setOwnedTrackingRequestStatus(request, 'track_feedback_status_sent', 'success');
      trackFeedbackTitle?.focus();
    } catch (error) {
      if (!isCurrentTrackingRequest(request)) return;
      setOwnedTrackingRequestStatus(
        request,
        error instanceof Error && error.message === 'missing_tracking_endpoint'
          ? 'track_status_missing_endpoint'
          : 'track_status_error',
        'error'
      );
    } finally {
      finishTrackingRequest(request);
    }
  }

  // --- Contact support or the courier (#412): masked in-app messages from a verified session ---

  const CONTACT_MESSAGE_MAX = 1000;
  const CONTACT_SUBJECT_MAX = 200;

  // The server decides what is offered: `can_message_courier` is true only while an active courier has the shipment.
  // No phone number, courier or run identifier ever reaches the page.
  function applyContact(payload) {
    const contact = (payload?.tracking || payload)?.contact;
    invalidateTrackingRequests(['contact']);
    if (trackContactForm) trackContactForm.reset();
    setFormStatus(trackContactStatus, '');
    state.contact.canSupport = contact?.can_contact_support === true;
    state.contact.canCourier = contact?.can_message_courier === true;
    state.contact.supportCaseOpen = contact?.support_case_open === true;
    state.contact.notice = '';
    setContactTarget(state.contact.canSupport ? 'support' : 'courier');
    const available = Boolean(state.trackingSessionToken) && (state.contact.canSupport || state.contact.canCourier);
    setContactView(available ? 'ready' : 'none');
  }

  function setContactView(view) {
    state.contact.view = view;
    renderContactCard();
  }

  function selectedContactTarget() {
    return trackContactTargets.find((input) => input.checked)?.value || '';
  }

  function setContactTarget(target) {
    trackContactTargets.forEach((input) => {
      input.checked = input.value === target;
    });
  }

  function contactTargetEnabled(target) {
    return target === 'courier' ? state.contact.canCourier : target === 'support' && state.contact.canSupport;
  }

  function renderContactCounter() {
    if (!trackContactCounter) return;
    const count = trackContactMessage ? trackContactMessage.value.length : 0;
    trackContactCounter.textContent = (getText('track_contact_counter', root.lang || 'en') || '')
      .replace('{count}', formatFeedbackNumber(count))
      .replace('{max}', formatFeedbackNumber(CONTACT_MESSAGE_MAX));
  }

  function renderContactCard() {
    if (!trackContact) return;
    const lang = root.lang || 'en';
    const { view, canSupport, canCourier, supportCaseOpen, notice } = state.contact;
    trackContact.hidden = view === 'none';
    if (view === 'none') return;
    const inFlight = state.trackingRequestInFlight.contact;
    // A target that closed (for example the courier finished the run) hands the choice to the one still open.
    if (!contactTargetEnabled(selectedContactTarget())) {
      setContactTarget(canSupport ? 'support' : canCourier ? 'courier' : '');
    }
    const target = selectedContactTarget();
    if (!inFlight) {
      trackContactTargets.forEach((input) => {
        input.disabled = !contactTargetEnabled(input.value);
      });
      if (trackContactSubmit) trackContactSubmit.disabled = !target;
    }
    const supportHintKey = !canSupport
      ? 'track_contact_support_off_hint'
      : supportCaseOpen ? 'track_contact_support_open_hint' : 'track_contact_support_hint';
    if (trackContactSupportHint) trackContactSupportHint.textContent = getText(supportHintKey, lang) || '';
    if (trackContactCourierHint) {
      trackContactCourierHint.textContent = getText(canCourier ? 'track_contact_courier_hint' : 'track_contact_courier_off_hint', lang) || '';
    }
    if (trackContactSubjectField) trackContactSubjectField.hidden = target !== 'support';
    const submitKey = target === 'courier' ? 'track_contact_submit_courier' : 'track_contact_submit_support';
    if (trackContactSubmit) {
      trackContactSubmit.dataset.i18n = submitKey;
      trackContactSubmit.textContent = getText(submitKey, lang) || '';
    }
    const noticeKey = notice === 'no_courier' ? 'track_contact_no_courier' : '';
    if (trackContactNotice) trackContactNotice.hidden = !noticeKey;
    if (trackContactNoticeTitle) trackContactNoticeTitle.textContent = noticeKey ? getText(`${noticeKey}_title`, lang) || '' : '';
    if (trackContactNoticeText) trackContactNoticeText.textContent = noticeKey ? getText(`${noticeKey}_text`, lang) || '' : '';
    renderContactCounter();
  }

  function resetContact() {
    invalidateTrackingRequests(['contact']);
    if (trackContactForm) trackContactForm.reset();
    setFormStatus(trackContactStatus, '');
    state.contact = { view: 'none', canSupport: false, canCourier: false, supportCaseOpen: false, notice: '' };
    renderContactCard();
  }

  // Customers see a short case reference (the last six characters, as operators see it), never the full identifier.
  function contactCaseReference(value) {
    const raw = typeof value === 'string' ? value.replace(/[^0-9a-z]/gi, '') : '';
    return raw.length >= 6 ? raw.slice(-6).toUpperCase() : '';
  }

  function resolveContactStatusKey(code) {
    if (code === 'invalid_request') return 'track_contact_status_invalid';
    if (code === 'rate_limited') return 'track_contact_status_rate_limited';
    if (code === 'disabled') return 'track_contact_status_disabled';
    return resolveTrackingErrorKey(code);
  }

  function markCourierUnavailable() {
    state.contact.canCourier = false;
    state.contact.notice = 'no_courier';
    const tracking = state.trackingPayload?.tracking || state.trackingPayload;
    if (tracking?.contact && typeof tracking.contact === 'object') tracking.contact.can_message_courier = false;
  }

  async function submitContact() {
    if (!trackContactForm || state.contact.view !== 'ready' || state.trackingRequestInFlight.contact) return;
    const target = selectedContactTarget();
    if (!contactTargetEnabled(target)) return;
    const message = String(trackContactMessage?.value || '').trim();
    const subject = target === 'support' ? String(trackContactSubject?.value || '').trim() : '';
    if (!message) {
      setFormStatus(trackContactStatus, 'track_contact_message_required', 'error');
      trackContactMessage?.focus();
      return;
    }
    if (message.length > CONTACT_MESSAGE_MAX) {
      setFormStatus(trackContactStatus, 'track_contact_message_too_long', 'error');
      trackContactMessage?.focus();
      return;
    }
    if (subject.length > CONTACT_SUBJECT_MAX) {
      setFormStatus(trackContactStatus, 'track_contact_subject_too_long', 'error');
      trackContactSubject?.focus();
      return;
    }
    if (!state.trackingSessionToken) {
      setFormStatus(trackContactStatus, 'track_status_invalid_session', 'error');
      return;
    }

    const body = { session_token: state.trackingSessionToken, target, message };
    // The server accepts a subject only for support.
    if (target === 'support') body.subject = subject || null;
    const wasLangToggleDisabled = Boolean(langToggle?.disabled);
    const releaseControls = lockMutableControls([trackContactForm]);
    const request = beginTrackingRequest('contact', {
      release: () => {
        state.trackingRequestInFlight.contact = false;
        releaseControls();
        if (langToggle) langToggle.disabled = wasLangToggleDisabled;
        renderContactCard();
      },
      statusEl: trackContactStatus,
    });
    state.trackingRequestInFlight.contact = true;
    if (trackContactSubmit) trackContactSubmit.disabled = true;
    if (langToggle) langToggle.disabled = true;
    state.contact.notice = '';
    renderContactCard();
    claimTrackingRequestLoadingStatus(request);
    try {
      const { response, data } = await postTracking('contact', body, request.controller);
      if (!isCurrentTrackingRequest(request)) return;
      if (!response.ok || !data || data.ok === false) {
        const code = data?.error?.code;
        if (code === 'invalid_session') {
          finishTrackingRequest(request);
          saveTrackingSession('');
          resetTrackingFlow({ clearReference: false });
          setFormStatus(trackLookupStatus, 'track_status_invalid_session', 'error');
          return;
        }
        if (code === 'no_active_courier') {
          // The notice sits inside the form's one status region, so revealing it is the announcement.
          markCourierUnavailable();
          setOwnedTrackingRequestStatus(request, '');
          renderContactCard();
          return;
        }
        setOwnedTrackingRequestStatus(request, resolveContactStatusKey(code), 'error');
        return;
      }
      if (trackContactMessage) trackContactMessage.value = '';
      if (trackContactSubject) trackContactSubject.value = '';
      if (target === 'support') state.contact.supportCaseOpen = true;
      renderContactCard();
      setOwnedTrackingRequestStatus(
        request,
        target === 'courier' ? 'track_contact_status_sent_courier' : 'track_contact_status_sent_support',
        'success'
      );
      if (target === 'support') appendBackendReference(trackContactStatus, contactCaseReference(data.support_case_id));
    } catch (error) {
      if (!isCurrentTrackingRequest(request)) return;
      setOwnedTrackingRequestStatus(
        request,
        error instanceof Error && error.message === 'missing_tracking_endpoint'
          ? 'track_status_missing_endpoint'
          : 'track_status_error',
        'error'
      );
    } finally {
      finishTrackingRequest(request);
    }
  }

  async function postTracking(action, body, controller = new AbortController()) {
    const url = resolveTrackingUrl(action);
    if (!url) throw new Error('missing_tracking_endpoint');
    const timeoutId = window.setTimeout(() => controller.abort(), PUBLIC_REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        headers: withPublicEdgeHeaders({
          accept: 'application/json',
          'content-type': 'application/json',
        }),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await readJsonSafe(response);
      return { response, data };
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  function restoreTrackingRequestSubmitButton(kind, button, wasDisabled) {
    if (!button) return;
    if (wasDisabled) {
      button.disabled = true;
      return;
    }
    if (kind === 'reschedule_date' && trackRescheduleForm?.dataset.available !== '1') {
      button.disabled = true;
      return;
    }
    button.disabled = false;
  }

  function asFiniteNumber(value, fallback) {
    const next = Number(value);
    return Number.isFinite(next) ? next : fallback;
  }

  function normalizeLat(value) {
    return Math.max(-85, Math.min(85, asFiniteNumber(value, 0)));
  }

  function normalizeLng(value) {
    let next = asFiniteNumber(value, 0);
    while (next > 180) next -= 360;
    while (next < -180) next += 360;
    return next;
  }

  const mapRuntime = {
    tileUrl: typeof runtime.mapTileUrl === 'string' && runtime.mapTileUrl.trim()
      ? runtime.mapTileUrl.trim()
      : 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    tileAttribution: typeof runtime.mapTileAttribution === 'string' && runtime.mapTileAttribution.trim()
      ? runtime.mapTileAttribution.trim()
      : '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    defaultLat: normalizeLat(runtime.mapDefaultLat ?? 24.7136),
    defaultLng: normalizeLng(runtime.mapDefaultLng ?? 46.6753),
    defaultZoom: Math.max(3, Math.min(18, Math.round(asFiniteNumber(runtime.mapDefaultZoom, 11)))),
    locateZoom: Math.max(3, Math.min(19, Math.round(asFiniteNumber(runtime.mapLocateZoom, 16)))),
    maxZoom: Math.max(3, Math.min(20, Math.round(asFiniteNumber(runtime.mapMaxZoom, 19)))),
  };

  const mapControllers = {
    inline: {
      key: 'inline',
      container: trackMapPicker,
      map: null,
      marker: null,
      zoomControl: null,
    },
    expanded: {
      key: 'expanded',
      container: trackMapDialogPicker,
      map: null,
      marker: null,
      zoomControl: null,
    },
  };

  function getLeaflet() {
    const maybeLeaflet = window.L;
    return maybeLeaflet && typeof maybeLeaflet.map === 'function' ? maybeLeaflet : null;
  }

  function setMapStatus(keyOrText = '', tone = 'neutral', options = {}) {
    state.mapStatus = {
      key: String(keyOrText || ''),
      tone,
      raw: Boolean(options.raw),
    };
    if (!trackMapStatus) return;
    const lang = root.lang || 'en';
    const text = options.raw ? String(keyOrText || '') : (getText(keyOrText, lang) || String(keyOrText || ''));
    trackMapStatus.textContent = text;
    trackMapStatus.hidden = !text;
    if (text) trackMapStatus.dataset.tone = tone;
    else delete trackMapStatus.dataset.tone;
  }

  function getActiveMapController() {
    if (trackMapOverlay && !trackMapOverlay.hidden && mapControllers.expanded.container) {
      return mapControllers.expanded;
    }
    return mapControllers.inline;
  }

  function buildMapIcon(L) {
    return L.divIcon({
      className: 'track-map-marker',
      html: '<span class="track-map-marker-pin" aria-hidden="true"></span>',
      iconSize: [22, 30],
      iconAnchor: [11, 30],
    });
  }

  function syncMapMarker(controller) {
    if (!controller || !controller.map || !controller.marker) return;
    if (!state.mapPin) {
      if (controller.map.hasLayer(controller.marker)) controller.marker.remove();
      return;
    }
    controller.marker.setLatLng([state.mapPin.lat, state.mapPin.lng]);
    if (!controller.map.hasLayer(controller.marker)) controller.marker.addTo(controller.map);
  }

  function invalidateMap(controller) {
    if (!controller?.map) return;
    window.requestAnimationFrame(() => controller.map.invalidateSize(false));
  }

  function focusMapOnPin(controller, zoom) {
    if (!controller?.map || !state.mapPin) return;
    controller.map.setView(
      [state.mapPin.lat, state.mapPin.lng],
      Math.max(3, Math.min(mapRuntime.maxZoom, Math.round(asFiniteNumber(zoom, controller.map.getZoom())))),
      { animate: isMotionOn() }
    );
  }

  function syncTrackingMapLocale(controller) {
    if (!controller?.map) return;
    const L = getLeaflet();
    const lang = root.lang || 'en';
    const position = root.dir === 'rtl' ? 'topright' : 'topleft';
    const zoomInTitle = getText('track_location_map_zoom_in', lang);
    const zoomOutTitle = getText('track_location_map_zoom_out', lang);

    if (controller.zoomControl) {
      if (controller.zoomControl.options) {
        controller.zoomControl.options.zoomInTitle = zoomInTitle;
        controller.zoomControl.options.zoomOutTitle = zoomOutTitle;
      }
      const currentPosition = typeof controller.zoomControl.getPosition === 'function'
        ? controller.zoomControl.getPosition()
        : controller.zoomControl.options?.position;
      if (currentPosition !== position) {
        if (typeof controller.zoomControl.setPosition === 'function') {
          controller.zoomControl.setPosition(position);
        } else if (L && typeof controller.zoomControl.remove === 'function') {
          controller.zoomControl.remove();
          controller.zoomControl = L.control.zoom({
            position,
            zoomInTitle,
            zoomOutTitle,
          }).addTo(controller.map);
        }
      }
    }

    const zoomContainer = typeof controller.zoomControl?.getContainer === 'function'
      ? controller.zoomControl.getContainer()
      : controller.container;
    const zoomInBtn = zoomContainer?.querySelector('.leaflet-control-zoom-in');
    if (zoomInBtn && zoomInTitle) {
      zoomInBtn.setAttribute('title', zoomInTitle);
      zoomInBtn.setAttribute('aria-label', zoomInTitle);
    }
    const zoomOutBtn = zoomContainer?.querySelector('.leaflet-control-zoom-out');
    if (zoomOutBtn && zoomOutTitle) {
      zoomOutBtn.setAttribute('title', zoomOutTitle);
      zoomOutBtn.setAttribute('aria-label', zoomOutTitle);
    }
  }

  function ensureTrackingMap(key) {
    const controller = mapControllers[key];
    const container = controller?.container;
    const L = getLeaflet();
    if (!controller || !container || !L) return controller;
    if (controller.map) {
      syncTrackingMapLocale(controller);
      return controller;
    }

    const map = L.map(container, {
      zoomControl: false,
      attributionControl: true,
      scrollWheelZoom: true,
      keyboard: true,
      minZoom: 3,
      maxZoom: mapRuntime.maxZoom,
      worldCopyJump: false,
    });

    L.tileLayer(mapRuntime.tileUrl, {
      attribution: mapRuntime.tileAttribution,
      maxZoom: mapRuntime.maxZoom,
    }).addTo(map);

    // Leaflet corners are physical; keep zoom at inline-start so the map toggle (inline-end) never covers it in RTL.
    const lang = root.lang || 'en';
    const zoomControl = L.control.zoom({
      position: root.dir === 'rtl' ? 'topright' : 'topleft',
      zoomInTitle: getText('track_location_map_zoom_in', lang),
      zoomOutTitle: getText('track_location_map_zoom_out', lang),
    }).addTo(map);
    map.attributionControl.setPrefix(false);
    map.setView([mapRuntime.defaultLat, mapRuntime.defaultLng], mapRuntime.defaultZoom);
    map.on('click', (event) => {
      if (state.trackingRequestInFlight.location_change) return;
      setMapPin(event.latlng.lat, event.latlng.lng, { centerActiveMap: false });
      setMapStatus('track_location_map_pending_confirm', 'info');
    });

    controller.map = map;
    controller.zoomControl = zoomControl;
    controller.marker = L.marker([mapRuntime.defaultLat, mapRuntime.defaultLng], {
      icon: buildMapIcon(L),
      keyboard: false,
    });

    syncTrackingMapLocale(controller);
    syncMapMarker(controller);
    invalidateMap(controller);
    return controller;
  }

  function syncMapPinUi() {
    const pin = state.mapPin;
    [trackMapPicker, trackMapDialogPicker].forEach((pickerEl) => {
      if (!pickerEl) return;
      pickerEl.classList.toggle('is-empty', !pin);
      pickerEl.classList.toggle('has-pin', Boolean(pin));
      pickerEl.classList.toggle('is-confirmed', Boolean(pin && state.mapPinConfirmed));
    });
    trackMapClearEls.forEach((btn) => {
      btn.disabled = !pin;
    });
    trackMapConfirmEls.forEach((btn) => {
      btn.hidden = !pin;
      btn.disabled = !pin;
      // Command button: keeps its data-i18n name and no aria-pressed; the map status announces success (#1621).
      btn.classList.toggle('is-confirmed', Boolean(pin && state.mapPinConfirmed));
    });
    trackMapLocateEls.forEach((btn) => {
      btn.disabled = state.mapLocateInFlight;
      btn.setAttribute('aria-busy', state.mapLocateInFlight ? 'true' : 'false');
    });
    if (trackMapValue) {
      const lang = root.lang || 'en';
      if (!pin) {
        trackMapValue.textContent = getText('track_location_map_empty', lang) || '';
      } else {
        const template = getText('track_location_map_value', lang) || 'Pin: {lat}, {lng}';
        const formatter = new Intl.NumberFormat(lang, { minimumFractionDigits: 5, maximumFractionDigits: 5 });
        const coordinates = { '{lat}': formatter.format(pin.lat), '{lng}': formatter.format(pin.lng) };
        trackMapValue.replaceChildren(...template.split(/(\{lat\}|\{lng\})/).map((part) => {
          if (!Object.hasOwn(coordinates, part)) return part;
          const bdi = document.createElement('bdi');
          bdi.textContent = coordinates[part];
          return bdi;
        }));
      }
    }
    Object.values(mapControllers).forEach((controller) => {
      const shouldInit = controller.key === 'expanded'
        ? Boolean(trackMapOverlay && !trackMapOverlay.hidden)
        : Boolean(resultsStage && !resultsStage.hidden);
      if (!controller.map && !shouldInit) return;
      if (shouldInit) ensureTrackingMap(controller.key);
      syncMapMarker(controller);
    });
  }

  function resetMapPin(options = {}) {
    state.mapLocateSeq += 1;
    state.mapLocateInFlight = false;
    state.mapPin = null;
    state.mapPinConfirmed = false;
    syncMapPinUi();
    if (!options.preserveStatus) setMapStatus('');
  }

  function setMapPin(lat, lng, options = {}) {
    state.mapPin = {
      lat: Number(normalizeLat(lat).toFixed(6)),
      lng: Number(normalizeLng(lng).toFixed(6)),
    };
    state.mapPinConfirmed = false;
    syncMapPinUi();

    const activeController = getActiveMapController();
    ensureTrackingMap(activeController.key);
    const fallbackZoom = activeController?.map?.getZoom() || mapRuntime.defaultZoom;
    const zoomTarget = Math.max(
      3,
      Math.min(mapRuntime.maxZoom, Math.round(asFiniteNumber(options.zoom, fallbackZoom)))
    );

    if (options.centerAll) {
      Object.values(mapControllers).forEach((controller) => {
        ensureTrackingMap(controller.key);
        focusMapOnPin(controller, zoomTarget);
      });
      return;
    }

    if (options.centerActiveMap !== false) {
      const controller = getActiveMapController();
      ensureTrackingMap(controller.key);
      focusMapOnPin(controller, zoomTarget);
    }
  }

  function setMapPinAtCenter(controller = getActiveMapController()) {
    const resolved = ensureTrackingMap(controller.key);
    const center = resolved?.map
      ? resolved.map.getCenter()
      : { lat: mapRuntime.defaultLat, lng: mapRuntime.defaultLng };
    setMapPin(center.lat, center.lng, { centerActiveMap: false });
    setMapStatus('track_location_map_pending_confirm', 'info');
  }

  function bindMapPicker(pickerEl) {
    if (!pickerEl || pickerEl.dataset.bound === '1') return;
    pickerEl.dataset.bound = '1';
    pickerEl.addEventListener('click', (e) => {
      const key = pickerEl === trackMapDialogPicker ? 'expanded' : 'inline';
      const controller = mapControllers[key];
      if (controller?.map) return;
      if (state.trackingRequestInFlight.location_change) return;
      const rect = pickerEl.getBoundingClientRect();
      const xRatio = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0.5;
      const yRatio = rect.height > 0 ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0.5;
      const lat = normalizeLat(mapRuntime.defaultLat + (0.5 - yRatio) * 0.08);
      const lng = normalizeLng(mapRuntime.defaultLng + (xRatio - 0.5) * 0.08);
      setMapPin(lat, lng, { centerAll: true, centerActiveMap: false });
      setMapStatus('track_location_map_pending_confirm', 'info');
    });
    pickerEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (state.trackingRequestInFlight.location_change) return;
        const key = pickerEl === trackMapDialogPicker ? 'expanded' : 'inline';
        setMapPinAtCenter(mapControllers[key]);
      }
    });
  }

  function locateUserOnMap() {
    if (state.mapLocateInFlight) return;
    if (!window.isSecureContext || !navigator.geolocation) {
      setMapStatus('track_location_map_locate_unavailable', 'error');
      return;
    }

    state.mapLocateInFlight = true;
    state.mapLocateSeq += 1;
    const requestId = state.mapLocateSeq;
    syncMapPinUi();
    setMapStatus('track_location_map_locating', 'info');

    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (requestId !== state.mapLocateSeq) return;
        state.mapLocateInFlight = false;
        const lat = position?.coords?.latitude;
        const lng = position?.coords?.longitude;
        setMapPin(lat, lng, {
          centerAll: false,
          zoom: mapRuntime.locateZoom,
        });
        syncMapPinUi();
        setMapStatus('track_location_map_located', 'info');
      },
      (error) => {
        if (requestId !== state.mapLocateSeq) return;
        state.mapLocateInFlight = false;
        syncMapPinUi();
        if (error && Number(error.code) === 1) {
          setMapStatus('track_location_map_locate_denied', 'error');
          return;
        }
        setMapStatus('track_location_map_locate_error', 'error');
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 60000,
      }
    );
  }

  function openMapOverlay(triggerEl) {
    if (!trackMapOverlay) return;
    state.mapOverlayTrigger = triggerEl instanceof HTMLElement ? triggerEl : null;
    trackMapOverlay.hidden = false;
    document.body.classList.add('track-map-overlay-open');
    const controller = ensureTrackingMap('expanded');
    syncMapPinUi();
    window.requestAnimationFrame(() => {
      invalidateMap(controller);
      if (state.mapPin) focusMapOnPin(controller, controller?.map?.getZoom() || mapRuntime.defaultZoom);
      if (trackMapDialogPicker) trackMapDialogPicker.focus();
    });
  }

  const DIALOG_FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  // Modal dialog keyboard contract: Escape closes from any control, Tab and Shift+Tab wrap inside.
  function handleMapOverlayKeydown(e) {
    if (trackMapOverlay.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeMapOverlay();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = [...trackMapOverlay.querySelectorAll(DIALOG_FOCUSABLE)]
      .filter((el) => el.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function closeMapOverlay() {
    if (!trackMapOverlay || trackMapOverlay.hidden) return;
    trackMapOverlay.hidden = true;
    document.body.classList.remove('track-map-overlay-open');
    invalidateMap(mapControllers.inline);
    const returnEl = state.mapOverlayTrigger;
    state.mapOverlayTrigger = null;
    if (returnEl && typeof returnEl.focus === 'function') {
      window.requestAnimationFrame(() => returnEl.focus());
    }
  }

  function refreshTrackingUiForLang() {
    if (!trackingPage) return;
    applyTrackLinks();
    applyHomeLinks();
    const lang = root.lang || 'en';
    if (trackMapPicker) {
      trackMapPicker.setAttribute('aria-label', getText('track_location_map_aria', lang) || 'Shipment location map');
    }
    if (trackMapDialogPicker) {
      trackMapDialogPicker.setAttribute('aria-label', getText('track_location_map_aria_expanded', lang) || 'Expanded shipment location map');
    }
    if (state.trackingPayload) renderTrackingPayload(state.trackingPayload, { preserveLanguageSwitchState: true });
    renderLiveDeliveryCard();
    renderProofCard();
    renderOptionCard();
    renderFeedbackCard();
    renderContactCard();
    syncMapPinUi();
    Object.values(mapControllers).forEach((controller) => {
      syncTrackingMapLocale(controller);
    });
    if (state.mapStatus.key) {
      setMapStatus(state.mapStatus.key, state.mapStatus.tone, { raw: state.mapStatus.raw });
    }
  }

  function focusMapConfirmButton() {
    const candidate = trackMapConfirmEls.find((btn) => !btn.hidden && !btn.disabled);
    if (candidate && typeof candidate.focus === 'function') candidate.focus();
  }

  function confirmMapPin() {
    if (!state.mapPin) {
      setMapStatus('track_location_map_empty', 'error');
      return;
    }
    state.mapPinConfirmed = true;
    syncMapPinUi();
    setMapStatus('track_location_map_confirmed', 'success');
    if (trackMapOverlay && !trackMapOverlay.hidden) closeMapOverlay();
  }

  async function hydrateTrackingSession() {
    if (!trackingPage) return;
    const token = loadTrackingSession();
    if (!token) return;
    const request = beginTrackingRequest('session');

    try {
      const { response, data } = await postTracking('session', {
        session_token: token,
      }, request.controller);
      if (!isCurrentTrackingRequest(request)) return;
      if (!response.ok || !data || data.ok === false) {
        saveTrackingSession('');
        setTrackingStage('lookup');
        setFormStatus(trackLookupStatus, 'track_status_invalid_session', 'error');
        focusTrackingReferenceInput();
        return;
      }

      saveTrackingSession(token);
      renderTrackingPayload(data);
      setTrackingStage('results');
      applyLiveDelivery(data);
      loadProof(data);
      loadOptions(data);
      applyFeedback(data);
      applyContact(data);
    } catch {
      if (!isCurrentTrackingRequest(request)) return;
      saveTrackingSession('');
    } finally {
      finishTrackingRequest(request);
    }
  }

  async function submitTrackingLookup() {
    if (!trackLookupForm) return;
    if (state.trackingLookupInFlight) return;
    if (!validateFormFields(trackLookupForm, trackLookupStatus)) return;
    const turnstileToken = getTurnstileToken();
    if (hasTurnstile() && !turnstileToken) {
      setFormStatus(trackLookupStatus, 'track_status_turnstile_required', 'error');
      return;
    }

    const fd = new FormData(trackLookupForm);
    state.trackingReference = String(fd.get('reference') || '').trim();
    const wasSubmitDisabled = Boolean(trackLookupSubmitBtn?.disabled);
    const request = beginTrackingRequest('lookup', {
      supersedeKeys: ['session', 'lookup', 'verify'],
      release: () => {
        state.trackingLookupInFlight = false;
        if (trackLookupSubmitBtn) trackLookupSubmitBtn.disabled = wasSubmitDisabled;
      },
      statusEl: trackLookupStatus,
      turnstileKey: 'tracking',
      turnstileToken,
    });
    state.trackingLookupInFlight = true;
    if (trackLookupSubmitBtn) trackLookupSubmitBtn.disabled = true;
    claimTrackingRequestLoadingStatus(request);

    try {
      const { response, data } = await postTracking('lookup', {
        reference: state.trackingReference,
        turnstile_token: turnstileToken,
      }, request.controller);
      if (!isCurrentTrackingRequest(request)) return;
      if (!response.ok || !data || data.ok === false) {
        setOwnedTrackingRequestStatus(request, resolveTrackingErrorKey(data?.error?.code), 'error');
        return;
      }
      const movedFocus = setTrackingStage('verify');
      setOwnedTrackingRequestStatus(request, '');
      setFormStatus(trackVerifyStatus, '');
      const input = trackVerifyForm && trackVerifyForm.querySelector('input[name="phone_last3"]');
      if (!movedFocus && input) input.focus();
    } catch (error) {
      if (!isCurrentTrackingRequest(request)) return;
      setOwnedTrackingRequestStatus(
        request,
        error instanceof Error && error.message === 'missing_tracking_endpoint'
          ? 'track_status_missing_endpoint'
          : 'track_status_error',
        'error'
      );
    } finally {
      finishTrackingRequest(request);
    }
  }

  async function submitTrackingVerify() {
    if (!trackVerifyForm) return;
    if (state.trackingVerifyInFlight) return;
    if (!validateFormFields(trackVerifyForm, trackVerifyStatus)) return;
    const turnstileToken = getTurnstileToken();
    if (hasTurnstile() && !turnstileToken) {
      setFormStatus(trackVerifyStatus, 'track_status_turnstile_required', 'error');
      return;
    }

    const fd = new FormData(trackVerifyForm);
    const wasSubmitDisabled = Boolean(trackVerifySubmitBtn?.disabled);
    const request = beginTrackingRequest('verify', {
      release: () => {
        state.trackingVerifyInFlight = false;
        if (trackVerifySubmitBtn) trackVerifySubmitBtn.disabled = wasSubmitDisabled;
      },
      statusEl: trackVerifyStatus,
      turnstileKey: 'tracking',
      turnstileToken,
    });
    state.trackingVerifyInFlight = true;
    if (trackVerifySubmitBtn) trackVerifySubmitBtn.disabled = true;
    claimTrackingRequestLoadingStatus(request);

    try {
      const { response, data } = await postTracking('verify', {
        reference: state.trackingReference,
        phone_last3: String(fd.get('phone_last3') || '').trim(),
        turnstile_token: turnstileToken,
      }, request.controller);
      if (!isCurrentTrackingRequest(request)) return;
      if (!response.ok || !data || data.ok === false) {
        setOwnedTrackingRequestStatus(request, resolveTrackingErrorKey(data?.error?.code), 'error');
        return;
      }

      saveTrackingSession(String(data.session_token || '').trim());
      clearTrackingRequestBanner();
      renderTrackingPayload(data);
      setTrackingStage('results');
      setOwnedTrackingRequestStatus(request, '');
      startLiveDelivery(data);
      loadProof(data);
      loadOptions(data);
      applyFeedback(data);
      applyContact(data);
    } catch (error) {
      if (!isCurrentTrackingRequest(request)) return;
      setOwnedTrackingRequestStatus(
        request,
        error instanceof Error && error.message === 'missing_tracking_endpoint'
          ? 'track_status_missing_endpoint'
          : 'track_status_error',
        'error'
      );
    } finally {
      finishTrackingRequest(request);
    }
  }

  async function submitTrackingRequest(kind) {
    const form = { reschedule_date: trackRescheduleForm, location_change: trackLocationForm, delivery_option: trackOptionForm }[kind];
    const statusEl = { reschedule_date: trackRescheduleStatus, location_change: trackLocationStatus, delivery_option: trackOptionStatus }[kind];
    if (!form) return;
    if (hasTrackingMutationInFlight()) return;
    if (!validateFormFields(form, statusEl)) return;
    if (!state.trackingSessionToken) {
      setFormStatus(statusEl, 'track_status_invalid_session', 'error');
      return;
    }
    if (kind === 'location_change' && !state.mapPin) {
      setFormStatus(statusEl, 'track_status_invalid_request', 'error');
      setMapStatus('track_location_map_empty', 'error');
      return;
    }
    if (kind === 'location_change' && !state.mapPinConfirmed) {
      setFormStatus(statusEl, 'track_status_invalid_request', 'error');
      setMapStatus('track_location_map_pending_confirm', 'error');
      focusMapConfirmButton();
      return;
    }
    if (kind === 'delivery_option' && !validateOptionConsent()) return;
    const turnstileToken = hasTurnstile() ? getTurnstileToken() : '';

    const fd = new FormData(form);
    const draft = captureTrackingRequestDraft(kind);
    const payload = kind === 'delivery_option' ? buildOptionPayload() : kind === 'reschedule_date'
      ? {
          requested_date: String(fd.get('requested_date') || '').trim(),
          notes: String(fd.get('notes') || '').trim(),
        }
      : {
          address_text: String(fd.get('address_text') || '').trim(),
          short_national_address: String(fd.get('short_national_address') || '').trim(),
          landmark: String(fd.get('landmark') || '').trim(),
          drop_point: String(fd.get('drop_point') || '').trim(),
          notes: String(fd.get('notes') || '').trim(),
          map_pin: state.mapPin
            ? { lat: state.mapPin.lat, lng: state.mapPin.lng }
            : null,
        };

    clearTrackingRequestBanner();
    const mutationButtons = [
      {
        kind: 'reschedule_date',
        button: trackRescheduleSubmitBtn,
        wasDisabled: Boolean(trackRescheduleSubmitBtn?.disabled),
      },
      {
        kind: 'location_change',
        button: trackLocationSubmitBtn,
        wasDisabled: Boolean(trackLocationSubmitBtn?.disabled),
      },
      {
        kind: 'delivery_option',
        button: trackOptionSubmit,
        wasDisabled: Boolean(trackOptionSubmit?.disabled),
      },
    ];
    const wasLangToggleDisabled = Boolean(langToggle?.disabled);
    const releaseMutableControlLock = lockMutableControls([
      trackRescheduleForm,
      trackLocationForm,
      trackOptionForm,
    ]);
    const request = beginTrackingRequest(kind, {
      release: () => {
        state.trackingRequestInFlight[kind] = false;
        mutationButtons.forEach(({ kind: buttonKind, button, wasDisabled }) => {
          restoreTrackingRequestSubmitButton(buttonKind, button, wasDisabled);
        });
        releaseMutableControlLock();
        syncOptionSections();
        reapplyTrackingMutationPolicy();
        if (langToggle) langToggle.disabled = wasLangToggleDisabled;
      },
      statusEl,
      turnstileKey: 'tracking',
      turnstileToken,
    });
    state.trackingRequestInFlight[kind] = true;
    mutationButtons.forEach(({ button }) => {
      if (button) button.disabled = true;
    });
    if (langToggle) langToggle.disabled = true;
    claimTrackingRequestLoadingStatus(request);
    try {
      const { response, data } = await postTracking('request', {
        session_token: state.trackingSessionToken,
        request_type: kind,
        payload,
        ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
      }, request.controller);
      if (!isCurrentTrackingRequest(request)) return;
      if (!response.ok || !data || data.ok === false) {
        if (data?.error?.code === 'invalid_session') {
          saveTrackingSession('');
          resetTrackingFlow({ clearReference: false });
          setFormStatus(trackLookupStatus, 'track_status_invalid_session', 'error');
          return;
        }
        if (kind === 'delivery_option' && data?.error?.code === 'changes_closed') {
          setOwnedTrackingRequestStatus(request, '');
          setOptionView('closed');
          return;
        }
        setOwnedTrackingRequestStatus(request, resolveTrackingErrorKey(data?.error?.code), 'error');
        return;
      }
      if (kind === 'delivery_option' && data.unchanged === true) {
        setOwnedTrackingRequestStatus(request, 'track_option_status_unchanged', 'success');
        return;
      }
      const outcome = typeof data.outcome === 'string' ? data.outcome.trim().toLowerCase() : 'pending_review';
      if (data.tracking) renderTrackingPayload(data);
      if (outcome === 'rejected') restoreTrackingRequestDraft(kind, draft);
      setTrackingRequestBanner(outcome, data);
      setOwnedTrackingRequestStatus(
        request,
        resolveTrackingRequestStatusKey(outcome),
        outcome === 'rejected' ? 'error' : 'success'
      );
      if (outcome !== 'rejected') {
        form.reset();
        if (kind === 'location_change') {
          resetMapPin();
          closeMapOverlay();
        }
      }
    } catch (error) {
      if (!isCurrentTrackingRequest(request)) return;
      setOwnedTrackingRequestStatus(
        request,
        error instanceof Error && error.message === 'missing_tracking_endpoint'
          ? 'track_status_missing_endpoint'
          : 'track_status_error',
        'error'
      );
    } finally {
      finishTrackingRequest(request);
    }
  }

  // --- Language ---

  function setLang(lang) {
    const next = knownLangs.has(lang) ? lang : 'en';
    root.lang = next;
    root.dir = next === 'ar' ? 'rtl' : 'ltr';
    writeStorageValue('localStorage', 'masarx_lang', next);

    if (langToggle) {
      langToggle.textContent = next === 'ar' ? 'EN' : 'AR';
      langToggle.setAttribute('aria-label', getText('lang_toggle_aria', next));
    }

    labelThemeToggle(next);
    labelMotionToggle(next);

    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.dataset.i18n;
      const value = getText(key, next);
      if (el.dataset.i18nHtml === 'true') el.innerHTML = value;
      else el.textContent = value;
    });

    document.querySelectorAll('[data-i18n-meta]').forEach((el) => {
      const key = el.dataset.i18nMeta;
      const value = getText(key, next);
      if (value) el.setAttribute('content', value);
    });

    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.dataset.i18nPlaceholder;
      const value = getText(key, next);
      el.setAttribute('placeholder', value);
    });

    document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
      const key = el.dataset.i18nAria;
      const value = getText(key, next);
      if (value) el.setAttribute('aria-label', value);
    });

    refreshFormStatusesForLang(next);
    applyTrackLinks();
    applyHomeLinks();
    refreshTrackingUiForLang();
    refreshTrackingRequestsLinks();
    refreshDriverDocumentsUiForLang();
    setDriverReviewNote(state.driverReviewNote);

    if (isMotionOn()) applyWordReveal();
  }

  // --- Tilt micro-interaction ---

  function setupTilt(el, { maxDeg = 5 } = {}) {
    if (!el || !('requestAnimationFrame' in window)) return;
    let raf = 0;

    const reset = () => {
      if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
      el.style.removeProperty('--rx');
      el.style.removeProperty('--ry');
    };

    el.addEventListener('pointermove', (e) => {
      if (!isMotionOn()) return;
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        const rect = el.getBoundingClientRect();
        const px = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const py = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const x = px - 0.5;
        const y = py - 0.5;
        const rx = (-y * maxDeg).toFixed(2);
        const ry = (x * maxDeg).toFixed(2);
        el.style.setProperty('--rx', `${rx}deg`);
        el.style.setProperty('--ry', `${ry}deg`);
        // C4: edge glow position
        el.style.setProperty('--edge-x', `${(px * 100).toFixed(1)}%`);
        el.style.setProperty('--edge-y', `${(py * 100).toFixed(1)}%`);
      });
    });

    el.addEventListener('pointerleave', reset);
    el.addEventListener('blur', reset);
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      reset();
    });
  }

  // Apply data-w attributes as CSS custom properties (avoids inline styles for CSP).
  document.querySelectorAll('.bar[data-w]').forEach((el) => {
    el.style.setProperty('--w', el.dataset.w);
  });

  // --- Mobile hamburger menu ---

  if (navToggle && navEl) {
    const closeNav = () => {
      navEl.classList.remove('is-open');
      navToggle.setAttribute('aria-expanded', 'false');
    };

    navToggle.addEventListener('click', () => {
      const open = navEl.classList.toggle('is-open');
      navToggle.setAttribute('aria-expanded', String(open));
    });

    navLinks.forEach((link) => {
      link.addEventListener('click', closeNav);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && navEl.classList.contains('is-open')) closeNav();
    });

    document.addEventListener('pointerdown', (e) => {
      if (!navEl.classList.contains('is-open')) return;
      if (navEl.contains(e.target) || navToggle.contains(e.target)) return;
      closeNav();
    });
  }

  // --- Wire UI events ---

  if (langToggle) {
    langToggle.addEventListener('click', () => {
      if (hasTrackingMutationInFlight()) return;
      const next = root.lang === 'ar' ? 'en' : 'ar';
      const href = buildLangHref(next);
      if (typeof runtime.navigate === 'function') {
        navigateTo(href);
        return;
      }
      invalidateTrackingRequests();
      if (window.history && typeof window.history.pushState === 'function') {
        try {
          window.history.pushState(null, '', href);
          setLang(next);
          return;
        } catch {
          // Fall back to full navigation if History API rejects the URL.
        }
      }
      window.location.assign(href);
    });
  }

  window.addEventListener('popstate', () => {
    const next = getPathLang();
    if (next !== (root.lang || 'en')) setLang(next);
  });

  if (themeToggle) {
    themeToggle.addEventListener('click', () => setTheme(isDarkTheme() ? 'light' : 'dark'));
  }

  if (motionToggle) {
    motionToggle.addEventListener('click', () => setMotion(isMotionOn() ? 'off' : 'on'));
  }

  // --- Initial state ---

  function readInitialMotion() {
    const fromQuery = query.get('motion');
    if (knownMotions.has(fromQuery)) return fromQuery;
    writeStorageValue('localStorage', LEGACY_MOTION_STORAGE_KEY, '');
    const stored = readStorageValue('localStorage', MOTION_STORAGE_KEY);
    return knownMotions.has(stored) ? stored : 'system';
  }

  const initialMotion = readInitialMotion();

  function readInitialTheme() {
    const fromQuery = query.get('theme');
    if (knownThemes.has(fromQuery)) return fromQuery;
    const stored = readStorageValue('localStorage', THEME_STORAGE_KEY);
    if (knownThemes.has(stored)) return stored;
    // Move a choice saved under the old landing key once, then drop that key.
    const legacy = readStorageValue('localStorage', LEGACY_THEME_STORAGE_KEY);
    if (legacy) writeStorageValue('localStorage', LEGACY_THEME_STORAGE_KEY, '');
    return knownThemes.has(legacy) ? legacy : 'system';
  }

  const initialTheme = readInitialTheme();

  const initialLang =
    pathLang
    || root.lang
    || 'en';

  setTheme(initialTheme);
  if (colorSchemeQuery) {
    const onColorSchemeChange = () => {
      if (themeMode === 'system') applyTheme(resolveSystemTheme());
    };
    if (colorSchemeQuery.addEventListener) colorSchemeQuery.addEventListener('change', onColorSchemeChange);
    else if (colorSchemeQuery.addListener) colorSchemeQuery.addListener(onColorSchemeChange);
  }
  setMotion(initialMotion);
  if (reducedMotionQuery) {
    const onReducedMotionChange = () => {
      if (motionMode === 'system') applyMotion(resolveSystemMotion());
    };
    if (reducedMotionQuery.addEventListener) reducedMotionQuery.addEventListener('change', onReducedMotionChange);
    else if (reducedMotionQuery.addListener) reducedMotionQuery.addListener(onReducedMotionChange);
  }

  // A form whose own endpoint is unset shows its unavailable message on load and cannot be used.
  function disableFormWithoutEndpoint(form, statusEl, messageKey) {
    // The DEV build already disables every form and shows its notice when no endpoint is set.
    if (!form || form.querySelector('.dev-form-disabled')) return;
    form.querySelectorAll('input, select, textarea, button').forEach((control) => { control.disabled = true; });
    if (!statusEl) return;
    statusEl.dataset.i18n = messageKey; // setLang renders it now and again on each language switch.
    statusEl.classList.add('is-error');
  }
  // The contact form also carries tenant signup, so it is unavailable only when neither endpoint is set.
  if (!resolveContactEndpoint() && !String(runtime.tenantSignupEndpoint || '').trim()) {
    disableFormWithoutEndpoint(contactForm, contactStatus, 'form_status_missing_endpoint');
  }
  if (!resolveDriverSignupEndpoint()) {
    disableFormWithoutEndpoint(driverForm, driverStatus, 'driver_form_status_missing_endpoint');
  }
  if (!resolveDriverStatusEndpoint()) {
    disableFormWithoutEndpoint(driverStatusForm, driverStatusLookup, 'driver_status_missing_endpoint');
  }
  if (!resolveTrackingEndpoint()) {
    disableFormWithoutEndpoint(trackLookupForm, trackLookupStatus, 'track_status_missing_endpoint');
    disableFormWithoutEndpoint(trackVerifyForm, trackVerifyStatus, 'track_status_missing_endpoint');
  }
  setLang(initialLang);

  applyRuntimeLinks();

  // Hide dead runtime links (fallback when optional URLs are unset).
  runtimeHrefEls.forEach((el) => {
    if (el.getAttribute('href') !== '#') return;
    const key = el.dataset.runtimeHref;
    if (key === 'docsUrl' || key === 'appUrl') el.style.display = 'none';
  });

  ensureTurnstile();

  ['input', 'change'].forEach((type) => document.addEventListener(type, (event) => clearFieldError(event.target)));

  if (contactForm) {
    contactForm.addEventListener('submit', (e) => {
      e.preventDefault();
      submitContactRequest();
    });

    tenantSignupBtn?.addEventListener('click', () => submitContactRequest('tenant'));
    contactForm.addEventListener('input', () => {
      setIntakeStatus('contact', '');
      setIntakeStatus('tenant', '');
    });
  }

  if (driverForm) {
    driverForm.addEventListener('submit', (e) => {
      e.preventDefault();
      submitDriverRequest();
    });

    driverForm.addEventListener('input', () => setIntakeStatus('driver', ''));
  }

  if (driverStatusForm) {
    driverStatusForm.addEventListener('submit', (e) => {
      e.preventDefault();
      submitDriverStatusLookup();
    });
    const clearDriverStatusResult = () => {
      state.driverStatusLookupGeneration += 1;
      clearDriverDocuments();
      setDriverStatusLookup('');
      setDriverReviewNote('');
    };
    driverStatusForm.addEventListener('input', clearDriverStatusResult);
    driverStatusForm.addEventListener('reset', clearDriverStatusResult);
  }

  if (driverDocumentsForm) {
    driverDocumentsForm.addEventListener('submit', (event) => { event.preventDefault(); submitDriverDocuments(); });
    driverDocumentsForm.querySelector('[data-driver-documents-abandon]')?.addEventListener('click', () => submitDriverDocuments('abandon'));
  }

  hydrateDriverStatusToken();
  if (trackingPage) {
    document.addEventListener('focusin', (event) => {
      lastFocusedTrackingStage = event.target instanceof Element ? event.target.closest('[data-track-stage]') : null;
    });
    setTrackingStage('lookup');
    resetMapPin();

    if (trackLookupForm) {
      trackLookupForm.addEventListener('submit', (e) => {
        e.preventDefault();
        submitTrackingLookup();
      });
      trackLookupForm.addEventListener('input', () => {
        invalidateTrackingRequests(['session', 'lookup', 'verify']);
        state.trackingReference = '';
        saveTrackingSession('');
        setFormStatus(trackLookupStatus, '');
      });
    }

    if (trackVerifyForm) {
      trackVerifyForm.addEventListener('submit', (e) => {
        e.preventDefault();
        submitTrackingVerify();
      });
      trackVerifyForm.addEventListener('input', () => {
        invalidateTrackingRequests('verify');
        setFormStatus(trackVerifyStatus, '');
      });
    }

    if (trackBackBtn) {
      trackBackBtn.addEventListener('click', () => {
        invalidateTrackingRequests(['session', 'lookup', 'verify']);
        const movedFocus = setTrackingStage('lookup');
        setFormStatus(trackVerifyStatus, '');
        resetTurnstile();
        if (!movedFocus) focusTrackingReferenceInput();
      });
    }

    trackResetEls.forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        resetTrackingFlow({ clearReference: true, scroll: true });
      });
    });
    trackRequestsLinks.forEach((link) => {
      link.addEventListener('click', (event) => {
        if (state.trackingStage !== 'results' && !resetTrackingFlow({ clearReference: false })) {
          event.preventDefault();
        }
      });
    });

    if (trackRescheduleForm) {
      trackRescheduleForm.addEventListener('submit', (e) => {
        e.preventDefault();
        submitTrackingRequest('reschedule_date');
      });
      trackRescheduleForm.addEventListener('input', () => {
        if (!state.trackingRequestInFlight.reschedule_date) setFormStatus(trackRescheduleStatus, '');
      });
    }

    if (trackLocationForm) {
      trackLocationForm.addEventListener('submit', (e) => {
        e.preventDefault();
        submitTrackingRequest('location_change');
      });
      trackLocationForm.addEventListener('input', () => {
        if (!state.trackingRequestInFlight.location_change) setFormStatus(trackLocationStatus, '');
      });
    }

    if (trackOptionForm) {
      trackOptionForm.addEventListener('submit', (e) => {
        e.preventDefault();
        submitTrackingRequest('delivery_option');
      });
      trackOptionForm.addEventListener('input', (e) => {
        if (!state.trackingRequestInFlight.delivery_option) clearOptionConsentError();
        if (!state.trackingRequestInFlight.delivery_option) setFormStatus(trackOptionStatus, '');
        if (e.target === trackOptionInstruction) renderOptionCounter();
      });
      trackOptionForm.addEventListener('change', (e) => {
        syncOptionSections();
        if (e.target === trackOptionBranchSelect) renderOptionBranches();
      });
    }

    if (trackFeedbackBody) {
      trackFeedbackBody.addEventListener('submit', (e) => {
        e.preventDefault();
        submitFeedback();
      });
      trackFeedbackBody.addEventListener('input', (e) => {
        if (!state.trackingRequestInFlight.feedback) setFormStatus(trackFeedbackStatus, '');
        if (e.target === trackFeedbackComment) renderFeedbackCounter();
      });
      trackFeedbackBody.addEventListener('change', () => renderFeedbackStars());
    }

    if (trackContactForm) {
      trackContactForm.addEventListener('submit', (e) => {
        e.preventDefault();
        submitContact();
      });
      trackContactForm.addEventListener('input', (e) => {
        if (!state.trackingRequestInFlight.contact) setFormStatus(trackContactStatus, '');
        if (e.target === trackContactMessage) renderContactCounter();
      });
      trackContactForm.addEventListener('change', (e) => {
        if (trackContactTargets.includes(e.target)) renderContactCard();
      });
    }

    bindMapPicker(trackMapPicker);
    bindMapPicker(trackMapDialogPicker);

    trackMapExpandEls.forEach((btn) => {
      btn.addEventListener('click', () => openMapOverlay(btn));
    });
    trackMapConfirmEls.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.trackingRequestInFlight.location_change) return;
        confirmMapPin();
      });
    });
    trackMapCenterEls.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.trackingRequestInFlight.location_change) return;
        setMapPinAtCenter();
      });
    });
    trackMapLocateEls.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.trackingRequestInFlight.location_change) return;
        locateUserOnMap();
      });
    });
    trackMapClearEls.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (state.trackingRequestInFlight.location_change) return;
        resetMapPin();
        if (trackMapOverlay && !trackMapOverlay.hidden && trackMapDialogPicker) {
          trackMapDialogPicker.focus();
        }
      });
    });
    trackMapCloseEls.forEach((btn) => {
      btn.addEventListener('click', closeMapOverlay);
    });
    if (trackMapOverlay) {
      trackMapOverlay.addEventListener('click', (e) => {
        if (e.target === trackMapOverlay) closeMapOverlay();
      });
      trackMapOverlay.addEventListener('keydown', handleMapOverlayKeydown);
    }

    if (trackProofGrid) {
      trackProofGrid.addEventListener('click', (e) => {
        const thumb = e.target instanceof Element ? e.target.closest('[data-track-proof-index]') : null;
        if (thumb) openProofDialog(Number(thumb.dataset.trackProofIndex));
      });
    }
    if (trackProofReload) trackProofReload.addEventListener('click', () => loadProof());
    if (trackProofReverify) {
      trackProofReverify.addEventListener('click', () => resetTrackingFlow({ clearReference: false, scroll: true }));
    }
    if (trackProofClose) trackProofClose.addEventListener('click', () => closeProofDialog());
    if (trackProofNext) trackProofNext.addEventListener('click', showNextProof);
    if (trackProofOverlay) {
      trackProofOverlay.addEventListener('keydown', handleProofDialogKeydown);
      trackProofOverlay.addEventListener('click', (e) => {
        if (e.target === trackProofOverlay) closeProofDialog();
      });
    }
    document.addEventListener('visibilitychange', handleLiveDeliveryVisibility);
    if (trackCourierRetry) trackCourierRetry.addEventListener('click', () => fetchLiveDelivery());
    if (trackCourierReverify) {
      trackCourierReverify.addEventListener('click', () => resetTrackingFlow({ clearReference: false, scroll: true }));
    }
    window.addEventListener('pagehide', () => invalidateTrackingRequests());
    hydrateTrackingSession();
    syncMapPinUi();
  }
  // Tilt micro-interaction.
  tiltEls.forEach((el) => setupTilt(el, { maxDeg: 4 }));

  // --- Scroll progress ---

  if ('requestAnimationFrame' in window) {
    let rafScroll = 0;

    const updateScroll = () => {
      const doc = document.documentElement;
      const max = Math.max(1, doc.scrollHeight - window.innerHeight);
      const scrollY = window.scrollY || doc.scrollTop || 0;
      const next = Math.max(0, Math.min(1, scrollY / max));
      root.style.setProperty('--scroll', next.toFixed(4));

      // C2: parallax on hero
      if (heroSection && isMotionOn()) {
        const parallax = Math.min(scrollY, 600);
        heroSection.style.setProperty('--parallax', parallax.toFixed(1));
      }
    };

    const onScroll = () => {
      if (rafScroll) return;
      rafScroll = window.requestAnimationFrame(() => {
        rafScroll = 0;
        updateScroll();
      });
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    updateScroll();
  }

  // --- Scroll reveal ---

  let revealObserver = null;
  const focusRevealObservers = [];

  function unobserveFocusRevealed(el) {
    if (!el) return;
    if (revealObserver) revealObserver.unobserve(el);
    focusRevealObservers.forEach(({ observer, target }) => {
      if (target === el || el.contains(target)) observer.unobserve(target);
    });
  }

  // Keyboard focus inside any reveal container marks it revealed at once and keeps it shown after focus leaves (#1888).
  function revealForFocus(target) {
    if (!(target instanceof Element)) return;
    for (
      let node = target.closest('.reveal, [data-reveal]');
      node;
      node = node.parentElement ? node.parentElement.closest('.reveal, [data-reveal]') : null
    ) {
      node.classList.add('is-inview', 'is-focus-revealed');
      node.querySelectorAll('.compare-card, .cap-card, .grid-2 .card').forEach((card) => {
        card.classList.add('is-card-visible', 'is-focus-revealed');
      });
      node.querySelectorAll('.step-card').forEach((step) => {
        step.classList.add('is-step-visible', 'is-focus-revealed');
      });
      node.querySelectorAll('.step-connector').forEach((conn) => {
        conn.classList.add('is-connector-drawn');
      });
      unobserveFocusRevealed(node);
    }
    const card = target.closest('.compare-card, .step-card, .cap-card, .grid-2 .card');
    if (card) {
      card.classList.add(card.classList.contains('step-card') ? 'is-step-visible' : 'is-card-visible', 'is-focus-revealed');
    }
  }

  if (isMotionOn() && 'IntersectionObserver' in window) {
    const revealEls = document.querySelectorAll('.reveal, [data-reveal]');
    revealObserver = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        e.target.classList.add('is-inview');
        revealObserver.unobserve(e.target);
      });
    }, { threshold: 0.14 });
    revealEls.forEach((el) => revealObserver.observe(el));
  } else {
    document.querySelectorAll('.reveal, [data-reveal]').forEach((el) => el.classList.add('is-inview'));
  }

  document.addEventListener('focusin', (e) => {
    revealForFocus(e.target);
  });
  if (document.activeElement) revealForFocus(document.activeElement);

  // --- Smooth scroll with header offset ---

  const pageHeader = document.querySelector('.header');
  if (pageHeader) {
    const updateScrollOffset = () => {
      root.style.setProperty('--scroll-offset', `${pageHeader.offsetHeight + 16}px`);
    };
    updateScrollOffset();
    window.addEventListener('resize', updateScrollOffset, { passive: true });
    if ('ResizeObserver' in window) new ResizeObserver(updateScrollOffset).observe(pageHeader);
  }
  // Use the measured header offset without deferring the form's initial focus.
  void applyDriverRoute();

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented) return;
    const link = e.target.closest('a[href^="#"]');
    if (!link) return;
    const id = link.getAttribute('href').slice(1);
    if (!id) return;
    const target = document.getElementById(id);
    if (!target) return;
    e.preventDefault();
    const header = document.querySelector('.header');
    const offset = (header ? header.offsetHeight : 0) + 16;
    const top = target.getBoundingClientRect().top + window.scrollY - offset;
    window.scrollTo({ top, behavior: isMotionOn() ? 'smooth' : 'auto' });
    history.pushState(null, '', `#${id}`);
    // preventDefault drops the native move of the Tab starting point to the target, so focus the target and Tab continues from it (#1618).
    // A target script already focused (a tracking stage heading or a form field) keeps that focus.
    if (target.contains(document.activeElement)) return;
    if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
  });

  // --- Active section indicator in nav ---

  if ('IntersectionObserver' in window && navLinks.length) {
    const navSections = navLinks
      .map((a) => {
        const id = (a.getAttribute('href') || '').replace('#', '');
        return id ? document.getElementById(id) : null;
      })
      .filter(Boolean);

    if (navSections.length) {
      let lastActiveLink = null;

      const navObserver = new IntersectionObserver((entries) => {
        let anyIntersecting = false;
        entries.forEach((entry) => {
          const link = navLinks.find((a) => a.getAttribute('href') === `#${entry.target.id}`);
          if (!link) return;
          if (entry.isIntersecting) {
            anyIntersecting = true;
            navLinks.forEach((a) => a.removeAttribute('aria-current'));
            link.setAttribute('aria-current', 'true');
            lastActiveLink = link;
          }
        });

        if (!anyIntersecting && lastActiveLink) {
          const stillActive = navLinks.some((a) => a.getAttribute('aria-current') === 'true');
          if (!stillActive) {
            lastActiveLink.setAttribute('aria-current', 'true');
          }
        }
      }, { rootMargin: '-20% 0px -60% 0px', threshold: 0 });

      navSections.forEach((sec) => navObserver.observe(sec));
    }
  }

  // --- Word-by-word hero text reveal ---

  function splitIntoWords(el) {
    if (!el) return;
    const text = el.textContent || '';
    const words = text.split(/\s+/).filter(Boolean);
    el.textContent = '';
    words.forEach((word, i) => {
      if (i > 0) el.appendChild(document.createTextNode(' '));
      const span = document.createElement('span');
      span.className = 'word';
      span.textContent = word;
      span.style.setProperty('--word-i', String(i));
      el.appendChild(span);
    });
  }

  function applyWordReveal() {
    const heroH1 = document.querySelector('.hero h1');
    const heroP = document.querySelector('.hero-copy > p');
    if (heroH1) splitIntoWords(heroH1);
    if (heroP) splitIntoWords(heroP);
  }

  if (isMotionOn()) applyWordReveal();

  // --- Animated number counters ---

  function countUp(el, target, durationMs) {
    if (!el) return;
    const dur = durationMs || 900;
    const start = performance.now();
    const prefix = el.dataset.countPrefix || '';
    const suffix = el.dataset.countSuffix || '';
    const step = (now) => {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      const current = Math.round(eased * target);
      el.textContent = prefix + current + suffix;
      if (t < 1) requestAnimationFrame(step);
    };
    el.textContent = prefix + '0' + suffix;
    requestAnimationFrame(step);
  }

  function triggerCounters(container) {
    if (!container) return;
    const els = [...container.querySelectorAll('[data-count-to]')];
    els.forEach((el, i) => {
      if (el.dataset.counted === '1') return;
      el.dataset.counted = '1';
      const target = parseInt(el.dataset.countTo, 10) || 0;
      if (!isMotionOn()) {
        const prefix = el.dataset.countPrefix || '';
        const suffix = el.dataset.countSuffix || '';
        el.textContent = prefix + target + suffix;
        return;
      }
      setTimeout(() => countUp(el, target, 900), i * 100);
    });
  }

  // Trigger proof bar counters on scroll reveal.
  if ('IntersectionObserver' in window) {
    const proofBar = document.querySelector('.proof-bar');
    if (proofBar) {
      const proofObs = new IntersectionObserver((entries) => {
        entries.forEach((e) => {
          if (!e.isIntersecting) return;
          triggerCounters(proofBar);
          proofObs.unobserve(e.target);
        });
      }, { threshold: 0.3 });
      proofObs.observe(proofBar);
    }
  }

  // --- Lifecycle step stagger ---

  document.querySelectorAll('.lifecycle-step').forEach((el, i) => {
    el.style.setProperty('--lc-i', String(i));
  });

  // Immediately mark hero as in-view so lifecycle animation starts on page load
  if (heroSection) heroSection.classList.add('is-inview');

  // C7: Typewriter lifecycle replay
  if (isMotionOn() && heroSection) {
    let replayInterval = 0;
    let typewriterRunning = false;

    function typewriterMeta(el, text) {
      return new Promise((resolve) => {
        const startLang = root.lang || 'en';
        el.textContent = '';
        el.setAttribute('data-typing', '');
        let i = 0;
        const step = () => {
          if ((root.lang || 'en') !== startLang) {
            el.removeAttribute('data-typing');
            resolve();
            return;
          }
          if (i < text.length && isMotionOn()) {
            el.textContent += text[i];
            i++;
            setTimeout(step, 25 + Math.random() * 20);
          } else {
            el.textContent = text;
            el.removeAttribute('data-typing');
            resolve();
          }
        };
        step();
      });
    }

    async function replayLifecycleTypewriter() {
      if (typewriterRunning || !isMotionOn()) return;
      typewriterRunning = true;
      const steps = heroSection.querySelectorAll('.lifecycle-step');
      if (!steps.length) { typewriterRunning = false; return; }

      // Re-trigger step-in animation
      steps.forEach((s) => {
        s.style.removeProperty('animation');
        void s.offsetHeight;
        s.style.setProperty('animation', '');
      });

      // Type each meta sequentially
      for (const step of steps) {
        const meta = step.querySelector('.lifecycle-meta');
        if (!meta) continue;
        const lang = root.lang || 'en';
        const key = meta.dataset.i18n;
        const fullText = key ? getText(key, lang) : (meta.textContent || '');
        if (fullText) {
          await typewriterMeta(meta, fullText);
          await new Promise((r) => setTimeout(r, 120));
        }
      }
      typewriterRunning = false;
    }

    if ('IntersectionObserver' in window) {
      const heroReplayObs = new IntersectionObserver((entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            replayInterval = window.setInterval(replayLifecycleTypewriter, 10000);
          } else {
            window.clearInterval(replayInterval);
          }
        });
      }, { threshold: 0.2 });
      heroReplayObs.observe(heroSection);
    }
  }

  // --- Compare card entrance ---

  if ('IntersectionObserver' in window) {
    const compareSection = document.querySelector('#integration');
    if (compareSection) {
      const compareCards = [...compareSection.querySelectorAll('.compare-card')];
      compareCards.forEach((card, i) => card.style.setProperty('--card-i', String(i)));

      if (!isMotionOn()) {
        compareCards.forEach((card) => card.classList.add('is-card-visible'));
      } else {
        if (!compareSection.classList.contains('is-focus-revealed')) {
          const compareObs = new IntersectionObserver((entries) => {
            entries.forEach((e) => {
              if (!e.isIntersecting) return;
              compareCards.forEach((card) => card.classList.add('is-card-visible'));
              compareObs.unobserve(e.target);
            });
          }, { threshold: 0.12 });
          compareObs.observe(compareSection);
          focusRevealObservers.push({ observer: compareObs, target: compareSection });
        }
      }
    }
  }

  // --- 3-step card entrance ---

  if ('IntersectionObserver' in window) {
    const stepsContainer = document.querySelector('.steps-three');
    if (stepsContainer) {
      const stepCards = [...stepsContainer.querySelectorAll('.step-card')];
      stepCards.forEach((card, i) => card.style.setProperty('--step-i', String(i)));

      const stepConnectors = [...stepsContainer.querySelectorAll('.step-connector')];

      if (!isMotionOn()) {
        stepCards.forEach((s) => s.classList.add('is-step-visible'));
        stepConnectors.forEach((c) => c.classList.add('is-connector-drawn'));
      } else {
        if (!stepsContainer.closest('.is-focus-revealed')) {
          const stepObs = new IntersectionObserver((entries) => {
            entries.forEach((e) => {
              if (!e.isIntersecting) return;
              stepCards.forEach((card) => card.classList.add('is-step-visible'));
              // C5: draw connector lines after step cards appear
              stepConnectors.forEach((conn, ci) => {
                setTimeout(() => conn.classList.add('is-connector-drawn'), (ci + 1) * 200 + 300);
              });
              stepObs.unobserve(e.target);
            });
          }, { threshold: 0.12 });
          stepObs.observe(stepsContainer);
          focusRevealObservers.push({ observer: stepObs, target: stepsContainer });
        }
      }
    }
  }

  // --- Capability card stagger entrance ---

  if ('IntersectionObserver' in window) {
    const capSection = document.querySelector('#capabilities');
    if (capSection) {
      const capCards = [...capSection.querySelectorAll('.cap-card')];
      capCards.forEach((card, i) => card.style.setProperty('--cap-i', String(i)));

      if (!isMotionOn()) {
        capCards.forEach((card) => card.classList.add('is-card-visible'));
      } else {
        if (!capSection.classList.contains('is-focus-revealed')) {
          const capObs = new IntersectionObserver((entries) => {
            entries.forEach((e) => {
              if (!e.isIntersecting) return;
              capCards.forEach((card) => card.classList.add('is-card-visible'));
              capObs.unobserve(e.target);
            });
          }, { threshold: 0.12 });
          capObs.observe(capSection);
          focusRevealObservers.push({ observer: capObs, target: capSection });
        }
      }
    }
  }

  // --- Grid card stagger entrance ---

  if (isMotionOn() && 'IntersectionObserver' in window) {
    const grids = document.querySelectorAll('.grid-2');
    grids.forEach((grid) => {
      const cards = [...grid.querySelectorAll('.card')];
      cards.forEach((card, i) => card.style.setProperty('--card-i', String(i)));
    });

    const cardObs = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        const section = e.target;
        const cards = [...section.querySelectorAll('.grid-2 .card')];
        cards.forEach((card) => card.classList.add('is-card-visible'));
        cardObs.unobserve(section);
      });
    }, { threshold: 0.12 });

    document.querySelectorAll('.section.reveal').forEach((s) => {
      if (!s.classList.contains('is-focus-revealed') && s.querySelectorAll('.grid-2 .card').length) {
        cardObs.observe(s);
        focusRevealObservers.push({ observer: cardObs, target: s });
      }
    });
  }

  // --- Floating CTA on scroll ---

  if ('IntersectionObserver' in window) {
    const floatCta = document.querySelector('[data-float-cta]');
    const contactSection = document.querySelector('#contact');
    if (floatCta && heroSection && contactSection) {
      let heroVisible = true;
      let contactVisible = false;

      const floatLink = floatCta.querySelector('a');
      // Never hide the float while it holds focus (WCAG 2.4.11, #1427); focusout re-evaluates.
      const updateFloat = () => {
        const show = (!heroVisible && !contactVisible) || floatCta.contains(document.activeElement);
        floatCta.classList.toggle('is-visible', show);
        floatCta.setAttribute('aria-hidden', String(!show));
        if (floatLink) floatLink.setAttribute('tabindex', show ? '0' : '-1');
      };
      floatCta.addEventListener('focusout', updateFloat);

      const heroVisObs = new IntersectionObserver((entries) => {
        entries.forEach((e) => { heroVisible = e.isIntersecting; updateFloat(); });
      }, { threshold: 0 });

      const contactObs = new IntersectionObserver((entries) => {
        entries.forEach((e) => { contactVisible = e.isIntersecting; updateFloat(); });
      }, { threshold: 0 });

      heroVisObs.observe(heroSection);
      contactObs.observe(contactSection);
    }
  }

  // --- Form shake on invalid submit ---

  if (contactForm) {
    contactForm.addEventListener('invalid', () => {
      if (!isMotionOn()) return;
      contactForm.classList.add('form-shake');
    }, true);

    contactForm.addEventListener('animationend', (e) => {
      if (e.animationName === 'shake') contactForm.classList.remove('form-shake');
    });
  }

  // --- C1: Mouse-reactive aurora ---

  if (isMotionOn() && window.matchMedia && window.matchMedia('(pointer: fine)').matches) {
    let auroraRaf = 0;
    document.body.addEventListener('pointermove', (e) => {
      if (auroraRaf) return;
      auroraRaf = requestAnimationFrame(() => {
        auroraRaf = 0;
        const x = ((e.clientX / window.innerWidth) - 0.5) * 30;
        const y = ((e.clientY / window.innerHeight) - 0.5) * 30;
        document.body.style.setProperty('--aurora-x', `${x.toFixed(1)}px`);
        document.body.style.setProperty('--aurora-y', `${y.toFixed(1)}px`);
      });
    });
  }

  // --- C3: Cursor-following glow on primary buttons ---

  if (isMotionOn() && window.matchMedia && window.matchMedia('(pointer: fine)').matches) {
    document.querySelectorAll('.btn-primary').forEach((btn) => {
      let btnRaf = 0;
      btn.addEventListener('pointermove', (e) => {
        if (btnRaf) return;
        btnRaf = requestAnimationFrame(() => {
          btnRaf = 0;
          const rect = btn.getBoundingClientRect();
          const gx = e.clientX - rect.left;
          const gy = e.clientY - rect.top;
          btn.style.setProperty('--glow-x', `${gx.toFixed(0)}px`);
          btn.style.setProperty('--glow-y', `${gy.toFixed(0)}px`);
        });
      });
    });
  }

  // --- Lottie animations ---

  // Inline animation data (Bodymovin JSON format)
  const HERO_FLOW_DATA = {
    v: '5.7.4', fr: 30, ip: 0, op: 90, w: 400, h: 200,
    layers: [
      // Node 1
      { ty: 4, nm: 'n1', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 1, k: [{ t: 0, s: [60], e: [100] }, { t: 30, s: [100], e: [60] }, { t: 60, s: [60] }] }, p: { a: 0, k: [60, 100, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [24, 24] } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 1] }, w: { a: 0, k: 2 } }, { ty: 'fl', c: { a: 0, k: [0.31, 0.27, 0.90, 0.15] } }] },
      // Node 2
      { ty: 4, nm: 'n2', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 1, k: [{ t: 15, s: [60], e: [100] }, { t: 45, s: [100], e: [60] }, { t: 75, s: [60] }] }, p: { a: 0, k: [160, 70, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [24, 24] } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 1] }, w: { a: 0, k: 2 } }, { ty: 'fl', c: { a: 0, k: [0.06, 0.73, 0.51, 0.15] } }] },
      // Node 3
      { ty: 4, nm: 'n3', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 1, k: [{ t: 30, s: [60], e: [100] }, { t: 60, s: [100], e: [60] }, { t: 90, s: [60] }] }, p: { a: 0, k: [260, 130, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [24, 24] } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 1] }, w: { a: 0, k: 2 } }, { ty: 'fl', c: { a: 0, k: [0.31, 0.27, 0.90, 0.15] } }] },
      // Node 4
      { ty: 4, nm: 'n4', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 1, k: [{ t: 45, s: [60], e: [100] }, { t: 75, s: [100], e: [60] }, { t: 90, s: [60] }] }, p: { a: 0, k: [340, 80, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [24, 24] } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 1] }, w: { a: 0, k: 2 } }, { ty: 'fl', c: { a: 0, k: [0.06, 0.73, 0.51, 0.15] } }] },
      // Path 1→2
      { ty: 4, nm: 'p12', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 50 }, p: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'sh', ks: { a: 0, k: { v: [[60, 100], [160, 70]], i: [[0, 0], [0, 0]], o: [[40, -20], [0, 0]], c: false } } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.5] }, w: { a: 0, k: 1.5 }, d: [{ n: 'd', nm: 'dash', v: { a: 0, k: 4 } }, { n: 'g', nm: 'gap', v: { a: 0, k: 4 } }, { n: 'o', nm: 'offset', v: { a: 1, k: [{ t: 0, s: [0], e: [-40] }, { t: 90, s: [-40] }] } }] }, { ty: 'tm', s: { a: 1, k: [{ t: 0, s: [0], e: [0] }, { t: 20, s: [0] }] }, e: { a: 1, k: [{ t: 0, s: [0], e: [100] }, { t: 20, s: [100] }] } }] },
      // Path 2→3
      { ty: 4, nm: 'p23', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 50 }, p: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'sh', ks: { a: 0, k: { v: [[160, 70], [260, 130]], i: [[0, 0], [0, 0]], o: [[40, 20], [0, 0]], c: false } } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 0.5] }, w: { a: 0, k: 1.5 }, d: [{ n: 'd', nm: 'dash', v: { a: 0, k: 4 } }, { n: 'g', nm: 'gap', v: { a: 0, k: 4 } }, { n: 'o', nm: 'offset', v: { a: 1, k: [{ t: 0, s: [0], e: [-40] }, { t: 90, s: [-40] }] } }] }, { ty: 'tm', s: { a: 1, k: [{ t: 10, s: [0], e: [0] }, { t: 30, s: [0] }] }, e: { a: 1, k: [{ t: 10, s: [0], e: [100] }, { t: 30, s: [100] }] } }] },
      // Path 3→4
      { ty: 4, nm: 'p34', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 50 }, p: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'sh', ks: { a: 0, k: { v: [[260, 130], [340, 80]], i: [[0, 0], [0, 0]], o: [[30, -20], [0, 0]], c: false } } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.5] }, w: { a: 0, k: 1.5 }, d: [{ n: 'd', nm: 'dash', v: { a: 0, k: 4 } }, { n: 'g', nm: 'gap', v: { a: 0, k: 4 } }, { n: 'o', nm: 'offset', v: { a: 1, k: [{ t: 0, s: [0], e: [-40] }, { t: 90, s: [-40] }] } }] }, { ty: 'tm', s: { a: 1, k: [{ t: 20, s: [0], e: [0] }, { t: 40, s: [0] }] }, e: { a: 1, k: [{ t: 20, s: [0], e: [100] }, { t: 40, s: [100] }] } }] },
    ],
  };

  const STEP_CONNECT_DATA = {
    v: '5.7.4', fr: 30, ip: 0, op: 60, w: 200, h: 80,
    layers: [
      // Bracket sliding in
      { ty: 4, nm: 'bracket', ip: 0, op: 60, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 1, k: [{ t: 0, s: [-20, 40, 0], e: [30, 40, 0] }, { t: 15, s: [30, 40, 0] }] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'sh', ks: { a: 0, k: { v: [[8, -12], [0, -12], [0, 12], [8, 12]], i: [[0, 0], [0, 0], [0, 0], [0, 0]], o: [[0, 0], [0, 0], [0, 0], [0, 0]], c: false } } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 1] }, w: { a: 0, k: 2.5 } }] },
      // Arrow path
      { ty: 4, nm: 'arrow', ip: 0, op: 60, st: 0, sr: 1, ks: { o: { a: 0, k: 80 }, p: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'sh', ks: { a: 0, k: { v: [[50, 40], [130, 40]], i: [[0, 0], [0, 0]], o: [[0, 0], [0, 0]], c: false } } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 1] }, w: { a: 0, k: 2 }, d: [{ n: 'd', nm: 'dash', v: { a: 0, k: 6 } }, { n: 'g', nm: 'gap', v: { a: 0, k: 4 } }, { n: 'o', nm: 'offset', v: { a: 1, k: [{ t: 0, s: [0], e: [-30] }, { t: 60, s: [-30] }] } }] }, { ty: 'tm', s: { a: 0, k: 0 }, e: { a: 1, k: [{ t: 8, s: [0], e: [100] }, { t: 25, s: [100] }] } }] },
      // Endpoint circle
      { ty: 4, nm: 'endpoint', ip: 0, op: 60, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 0, k: [155, 40, 0] }, s: { a: 1, k: [{ t: 25, s: [80, 80], e: [110, 110] }, { t: 35, s: [110, 110], e: [100, 100] }, { t: 42, s: [100, 100] }] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [20, 20] } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 1] }, w: { a: 0, k: 2 } }, { ty: 'fl', c: { a: 0, k: [0.31, 0.27, 0.90, 0.2] } }] },
    ],
  };

  const STEP_CONFIGURE_DATA = {
    v: '5.7.4', fr: 30, ip: 0, op: 90, w: 200, h: 80, _loop: false,
    layers: [
      // Source field 1
      { ty: 4, nm: 'sf1', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 0, k: [30, 20, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'rc', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [40, 10] }, r: { a: 0, k: 3 } }, { ty: 'fl', c: { a: 0, k: [0.31, 0.27, 0.90, 0.3] } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.6] }, w: { a: 0, k: 1 } }] },
      // Source field 2
      { ty: 4, nm: 'sf2', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 0, k: [30, 40, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'rc', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [40, 10] }, r: { a: 0, k: 3 } }, { ty: 'fl', c: { a: 0, k: [0.31, 0.27, 0.90, 0.3] } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.6] }, w: { a: 0, k: 1 } }] },
      // Source field 3
      { ty: 4, nm: 'sf3', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 0, k: [30, 60, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'rc', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [40, 10] }, r: { a: 0, k: 3 } }, { ty: 'fl', c: { a: 0, k: [0.31, 0.27, 0.90, 0.3] } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.6] }, w: { a: 0, k: 1 } }] },
      // Target field 1
      { ty: 4, nm: 'tf1', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 0, k: [170, 20, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'rc', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [40, 10] }, r: { a: 0, k: 3 } }, { ty: 'fl', c: { a: 0, k: [0.06, 0.73, 0.51, 0.3] } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 0.6] }, w: { a: 0, k: 1 } }] },
      // Target field 2
      { ty: 4, nm: 'tf2', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 0, k: [170, 40, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'rc', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [40, 10] }, r: { a: 0, k: 3 } }, { ty: 'fl', c: { a: 0, k: [0.06, 0.73, 0.51, 0.3] } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 0.6] }, w: { a: 0, k: 1 } }] },
      // Target field 3
      { ty: 4, nm: 'tf3', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 0, k: [170, 60, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'rc', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [40, 10] }, r: { a: 0, k: 3 } }, { ty: 'fl', c: { a: 0, k: [0.06, 0.73, 0.51, 0.3] } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 0.6] }, w: { a: 0, k: 1 } }] },
      // Mapping line 1
      { ty: 4, nm: 'ml1', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 1, k: [{ t: 20, s: [0], e: [80] }, { t: 35, s: [80] }] }, p: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'sh', ks: { a: 0, k: { v: [[50, 20], [150, 20]], i: [[0, 0], [0, 0]], o: [[0, 0], [0, 0]], c: false } } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.7] }, w: { a: 0, k: 1.5 } }, { ty: 'tm', s: { a: 0, k: 0 }, e: { a: 1, k: [{ t: 20, s: [0], e: [100] }, { t: 40, s: [100] }] } }] },
      // Mapping line 2
      { ty: 4, nm: 'ml2', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 1, k: [{ t: 30, s: [0], e: [80] }, { t: 45, s: [80] }] }, p: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'sh', ks: { a: 0, k: { v: [[50, 40], [150, 40]], i: [[0, 0], [0, 0]], o: [[0, 0], [0, 0]], c: false } } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 0.7] }, w: { a: 0, k: 1.5 } }, { ty: 'tm', s: { a: 0, k: 0 }, e: { a: 1, k: [{ t: 30, s: [0], e: [100] }, { t: 50, s: [100] }] } }] },
      // Mapping line 3
      { ty: 4, nm: 'ml3', ip: 0, op: 90, st: 0, sr: 1, ks: { o: { a: 1, k: [{ t: 40, s: [0], e: [80] }, { t: 55, s: [80] }] }, p: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100] } }, shapes: [{ ty: 'sh', ks: { a: 0, k: { v: [[50, 60], [150, 60]], i: [[0, 0], [0, 0]], o: [[0, 0], [0, 0]], c: false } } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.7] }, w: { a: 0, k: 1.5 } }, { ty: 'tm', s: { a: 0, k: 0 }, e: { a: 1, k: [{ t: 40, s: [0], e: [100] }, { t: 60, s: [100] }] } }] },
    ],
  };

  const STEP_GOLIVE_DATA = {
    v: '5.7.4', fr: 30, ip: 0, op: 75, w: 200, h: 80,
    layers: [
      // Center dot
      { ty: 4, nm: 'center', ip: 0, op: 75, st: 0, sr: 1, ks: { o: { a: 0, k: 100 }, p: { a: 0, k: [100, 40, 0] }, s: { a: 1, k: [{ t: 0, s: [100, 100], e: [115, 115] }, { t: 15, s: [115, 115], e: [100, 100] }, { t: 30, s: [100, 100], e: [115, 115] }, { t: 45, s: [115, 115], e: [100, 100] }, { t: 60, s: [100, 100] }] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [12, 12] } }, { ty: 'fl', c: { a: 0, k: [0.31, 0.27, 0.90, 1] } }] },
      // Ring 1
      { ty: 4, nm: 'r1', ip: 0, op: 75, st: 0, sr: 1, ks: { o: { a: 1, k: [{ t: 0, s: [70], e: [0] }, { t: 25, s: [0] }] }, p: { a: 0, k: [100, 40, 0] }, s: { a: 1, k: [{ t: 0, s: [40, 40], e: [200, 200] }, { t: 25, s: [200, 200] }] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [30, 30] } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.6] }, w: { a: 0, k: 1.5 } }] },
      // Ring 2
      { ty: 4, nm: 'r2', ip: 10, op: 75, st: 10, sr: 1, ks: { o: { a: 1, k: [{ t: 10, s: [70], e: [0] }, { t: 35, s: [0] }] }, p: { a: 0, k: [100, 40, 0] }, s: { a: 1, k: [{ t: 10, s: [40, 40], e: [200, 200] }, { t: 35, s: [200, 200] }] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [30, 30] } }, { ty: 'st', c: { a: 0, k: [0.06, 0.73, 0.51, 0.5] }, w: { a: 0, k: 1.5 } }] },
      // Ring 3
      { ty: 4, nm: 'r3', ip: 20, op: 75, st: 20, sr: 1, ks: { o: { a: 1, k: [{ t: 20, s: [70], e: [0] }, { t: 45, s: [0] }] }, p: { a: 0, k: [100, 40, 0] }, s: { a: 1, k: [{ t: 20, s: [40, 40], e: [200, 200] }, { t: 45, s: [200, 200] }] } }, shapes: [{ ty: 'el', p: { a: 0, k: [0, 0] }, s: { a: 0, k: [30, 30] } }, { ty: 'st', c: { a: 0, k: [0.31, 0.27, 0.90, 0.4] }, w: { a: 0, k: 1.5 } }] },
    ],
  };

  function initLottie() {
    if (typeof lottie === 'undefined') return;

    const animations = {
      'hero-flow': HERO_FLOW_DATA,
      'step-connect': STEP_CONNECT_DATA,
      'step-configure': STEP_CONFIGURE_DATA,
      'step-golive': STEP_GOLIVE_DATA,
    };

    document.querySelectorAll('[data-lottie]').forEach((container) => {
      const key = container.dataset.lottie;
      const data = animations[key];
      if (!data) return;

      const loopAnim = data._loop !== false;

      const anim = lottie.loadAnimation({
        container,
        renderer: 'svg',
        loop: loopAnim,
        autoplay: false,
        animationData: data,
      });

      // Lazy-play on scroll
      if ('IntersectionObserver' in window) {
        const obs = new IntersectionObserver((entries) => {
          entries.forEach((e) => {
            if (e.isIntersecting && isMotionOn()) {
              anim.play();
            } else {
              anim.pause();
            }
          });
        }, { threshold: 0.2 });
        obs.observe(container);
      }

      // Respect motion-off
      if (!isMotionOn()) {
        anim.goToAndStop(anim.totalFrames - 1, true);
      }
    });
  }

  initLottie();
})();
