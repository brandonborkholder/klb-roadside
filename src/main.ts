import "./styles.css";
import { authenticatePublicStuff, AuthenticationError } from "./auth";
import {
  type CameraSession,
  CameraError,
  calculatePinchZoom,
  captureVideoFrame,
  resizePhotoFile,
  startCamera,
} from "./camera";
import { formatCoordinates, getCurrentLocation, getLocationReadiness, latestNearbyReport, locationQuality } from "./location";
import {
  COUNTY_NOT_VERIFIED_MESSAGE,
  isLoudounCounty,
  OUTSIDE_LOUDOUN_MESSAGE,
  reverseGeocode,
} from "./geocoding";
import { submitReport, SubmissionError } from "./submission";
import { AppRepository } from "./storage";
import type { CapturedLocation, PendingDraft, Profile, SubmissionReceipt } from "./types";

type Screen = "splash" | "onboarding" | "capture" | "review" | "settings" | "success";

const OFFICIAL_FORM =
  "https://iframe.publicstuff.com/#/?client_id=1295&request_type_id=1011942";
const repository = new AppRepository();
const root = requireElement<HTMLElement>("app");
const announcer = requireElement<HTMLElement>("announcer");

let screen: Screen = "onboarding";
let previousScreen: "capture" | "review" = "capture";
let profile: Profile | null = null;
let draft: PendingDraft | null = null;
let receipt: SubmissionReceipt | null = null;
let cameraSession: CameraSession | null = null;
let cameraStarting = false;
let captureAttempt = 0;
let reviewPhotoUrl: string | null = null;
let draftSaveTimer: number | null = null;

function requireElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing required element #${id}`);
  return element as T;
}

function announce(message: string): void {
  announcer.textContent = "";
  window.setTimeout(() => {
    announcer.textContent = message;
  }, 20);
}

function setFeedback(id: string, message: string, kind: "error" | "success" = "error"): void {
  const element = requireElement<HTMLElement>(id);
  element.textContent = message;
  element.className = `feedback feedback-${kind}`;
  if (message) announce(message);
}

function setBusy(button: HTMLButtonElement, busy: boolean, label: string): void {
  button.disabled = busy;
  button.dataset.originalLabel ??= button.textContent ?? "";
  button.textContent = busy ? label : button.dataset.originalLabel;
}

function appHeader(title: string, showSettings = false): string {
  return `
    <header class="app-header">
      <div class="brand-lockup">
        <span class="mini-mark" aria-hidden="true">KLB</span>
        <div><p class="eyebrow">Loudoun County</p><h1>${title}</h1></div>
      </div>
      ${showSettings ? '<button id="open-settings" class="icon-button" type="button" aria-label="Settings">⚙</button>' : ""}
    </header>
  `;
}

function stopCamera(): void {
  captureAttempt += 1;
  cameraStarting = false;
  cameraSession?.stop();
  cameraSession = null;
}

function clearReviewPhoto(): void {
  if (reviewPhotoUrl) URL.revokeObjectURL(reviewPhotoUrl);
  reviewPhotoUrl = null;
}

function navigate(next: Screen): void {
  if (screen === "capture" && next !== "capture") stopCamera();
  if (screen === "review" && next !== "review") clearReviewPhoto();
  screen = next;
  render();
}

function bindSettingsButton(from: "capture" | "review"): void {
  requireElement<HTMLButtonElement>("open-settings").addEventListener("click", async () => {
    if (from === "review") await saveReviewFields();
    previousScreen = from;
    navigate("settings");
  });
}

function renderSplash(): void {
  root.innerHTML = `
    <main class="splash-page">
      <section class="splash-card" aria-labelledby="splash-title">
        <div class="brand-mark" aria-hidden="true">KLB</div>
        <p class="kicker">Loudoun County</p>
        <h1 id="splash-title">Report sign violations in a few steps.</h1>
        <ol class="splash-steps">
          <li>Create or sign in to a PublicStuff account.</li>
          <li>Take a clear photo of the sign and confirm its location.</li>
          <li>Review the details, then submit the report to Loudoun County.</li>
        </ol>
        <p class="splash-note">A PublicStuff account is required before you can submit a report.</p>
        <a class="secondary-link" href="${OFFICIAL_FORM}" target="_blank" rel="noreferrer">Register for PublicStuff</a>
        <button id="start-app" class="primary-button" type="button">Get started</button>
      </section>
    </main>
  `;
  requireElement<HTMLButtonElement>("start-app").addEventListener("click", async () => {
    await repository.markSplashSeen();
    screen = profile ? (draft ? "review" : "capture") : "onboarding";
    render();
  });
}

function renderOnboarding(): void {
  root.innerHTML = `
    <main class="page onboarding-page">
      ${appHeader("First-time setup")}
      <section class="intro-panel">
        <p class="kicker">Set up once. Capture quickly later.</p>
        <p>Your contact details and PublicStuff session stay in this browser on this phone. Your password is sent directly to PublicStuff and is never stored.</p>
      </section>
      <form id="setup-form" class="form-card">
        <fieldset>
          <legend>Complaint contact information</legend>
          <label>First and last name<input id="display-name" name="displayName" autocomplete="name" required /></label>
          <label>Complainant address<textarea id="contact-address" name="contactAddress" autocomplete="street-address" rows="2" required></textarea></label>
          <label>Email<input id="contact-email" name="email" type="email" autocomplete="email" required /></label>
          <label>Phone<input id="phone" name="phone" type="tel" autocomplete="tel" required /></label>
          <label>Keep contact information private?
            <select id="contact-disclosure" name="contactDisclosure" required>
              <option value="Yes">Yes — withhold it from records requests</option>
              <option value="No">No — it may be disclosed</option>
            </select>
          </label>
        </fieldset>
        <fieldset>
          <legend>PublicStuff account</legend>
          <p class="field-help">Loudoun requires a PublicStuff account before this complaint can be submitted. <a href="${OFFICIAL_FORM}" target="_blank" rel="noreferrer">Register for PublicStuff</a>.</p>
          <label>Account email<input id="account-email" name="accountEmail" type="email" autocomplete="username" required /></label>
          <label class="inline-check"><input id="same-email" type="checkbox" checked /> Same as contact email</label>
          <label>Password<input id="account-password" name="password" type="password" autocomplete="current-password" required /></label>
          <p class="field-help">The password is discarded immediately after login. Only the returned session key is stored.</p>
        </fieldset>
        <p id="setup-feedback" class="feedback" role="alert"></p>
        <button id="save-setup" class="primary-button" type="submit">Sign in and save setup</button>
      </form>
      <a class="official-link" href="${OFFICIAL_FORM}" target="_blank" rel="noreferrer">Register for PublicStuff</a>
    </main>
  `;

  const contactEmail = requireElement<HTMLInputElement>("contact-email");
  const accountEmail = requireElement<HTMLInputElement>("account-email");
  const sameEmail = requireElement<HTMLInputElement>("same-email");
  const syncEmail = () => {
    if (sameEmail.checked) accountEmail.value = contactEmail.value;
    accountEmail.readOnly = sameEmail.checked;
  };
  contactEmail.addEventListener("input", syncEmail);
  sameEmail.addEventListener("change", syncEmail);
  syncEmail();

  requireElement<HTMLFormElement>("setup-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    if (!form.reportValidity()) return;
    const submit = requireElement<HTMLButtonElement>("save-setup");
    setBusy(submit, true, "Signing in…");
    setFeedback("setup-feedback", "");
    const password = requireElement<HTMLInputElement>("account-password");
    try {
      const session = await authenticatePublicStuff(accountEmail.value.trim(), password.value);
      profile = profileFromSetup(session.apiKey);
      password.value = "";
      await repository.saveProfile(profile);
      announce("Setup saved. Starting camera.");
      navigate("capture");
    } catch (error) {
      password.value = "";
      setFeedback(
        "setup-feedback",
        error instanceof AuthenticationError ? error.message : "Could not save setup.",
      );
    } finally {
      setBusy(submit, false, "");
    }
  });

}

function profileFromSetup(apiKey: string): Profile {
  return {
    displayName: requireElement<HTMLInputElement>("display-name").value.trim(),
    contactAddress: requireElement<HTMLTextAreaElement>("contact-address").value.trim(),
    email: requireElement<HTMLInputElement>("contact-email").value.trim(),
    phone: requireElement<HTMLInputElement>("phone").value.trim(),
    contactDisclosure: requireElement<HTMLSelectElement>("contact-disclosure").value as
      | "Yes"
      | "No",
    publicStuffEmail: requireElement<HTMLInputElement>("account-email").value.trim(),
    publicStuffApiKey: apiKey,
    updatedAt: new Date().toISOString(),
  };
}

function renderCapture(): void {
  root.innerHTML = `
    <main class="capture-page">
      ${appHeader("Capture sign", true)}
      <section id="camera-stage" class="camera-stage" aria-label="Camera">
        <video id="camera-preview" playsinline muted></video>
        <div id="viewfinder" class="viewfinder" aria-hidden="true"><span></span></div>
        <div class="camera-message" id="camera-message">Starting rear camera…</div>
        <div class="capture-hud"><div id="zoom-chip" class="hud-chip">Starting 2× zoom…</div><div id="location-chip" class="hud-chip">Checking location…</div></div>
        <div class="camera-actions">
          <label class="photo-fallback" for="photo-file">Choose photo</label>
          <input id="photo-file" class="sr-only" type="file" accept="image/*" capture="environment" />
          <button id="shutter" class="shutter" type="button" aria-label="Take photo" disabled><span></span></button>
          <span class="action-spacer" aria-hidden="true"></span>
        </div>
      </section>
    </main>
  `;
  bindSettingsButton("capture");
  void activateCapture();
}

async function activateCapture(): Promise<void> {
  const attempt = ++captureAttempt;
  cameraStarting = true;
  const video = requireElement<HTMLVideoElement>("camera-preview");
  const cameraStage = requireElement<HTMLElement>("camera-stage");
  const shutter = requireElement<HTMLButtonElement>("shutter");
  const cameraMessage = requireElement<HTMLElement>("camera-message");
  const zoomChip = requireElement<HTMLElement>("zoom-chip");
  const locationChip = requireElement<HTMLElement>("location-chip");

  void getLocationReadiness().then((readiness) => {
    if (attempt !== captureAttempt) return;
    const labels = {
      ready: "Location ready",
      prompt: "Location requested after photo",
      blocked: "Enable location in Chrome settings",
      unsupported: "Location unavailable",
    } as const;
    locationChip.textContent = labels[readiness];
    locationChip.classList.toggle("location-error", readiness === "blocked" || readiness === "unsupported");
  });

  try {
    const session = await startCamera(video);
    if (attempt !== captureAttempt) {
      session.stop();
      return;
    }
    cameraSession = session;
    zoomChip.textContent = cameraSession.zoomLabel;
    cameraMessage.hidden = true;
    shutter.disabled = false;

    let pinchDistance = 0;
    let pinchZoom = cameraSession.zoom;
    const touchDistance = (touches: TouchList) =>
      Math.hypot(touches[0]!.clientX - touches[1]!.clientX, touches[0]!.clientY - touches[1]!.clientY);
    cameraStage.addEventListener(
      "touchstart",
      (event) => {
        if (event.touches.length !== 2 || !cameraSession) return;
        event.preventDefault();
        pinchDistance = touchDistance(event.touches);
        pinchZoom = cameraSession.zoom;
      },
      { passive: false },
    );
    cameraStage.addEventListener(
      "touchmove",
      (event) => {
        if (event.touches.length !== 2 || !cameraSession || pinchDistance === 0) return;
        event.preventDefault();
        const session = cameraSession;
        void session.setZoom(
          calculatePinchZoom(
            pinchZoom,
            pinchDistance,
            touchDistance(event.touches),
            session.minZoom,
            session.maxZoom,
          ),
        ).then((zoom) => {
          if (cameraSession !== session) return;
          zoomChip.textContent = session.zoomLabel;
        });
      },
      { passive: false },
    );
    cameraStage.addEventListener("touchend", () => {
      pinchDistance = 0;
    });
  } catch (error) {
    cameraMessage.textContent =
      error instanceof CameraError ? error.message : "Camera preview unavailable.";
    cameraMessage.classList.add("camera-error");
  } finally {
    if (attempt === captureAttempt) cameraStarting = false;
  }

  shutter.addEventListener("click", async () => {
    shutter.disabled = true;
    try {
      await storeCapturedPhoto(await captureVideoFrame(video, requireElement<HTMLElement>("viewfinder")));
    } catch (error) {
      cameraMessage.hidden = false;
      cameraMessage.textContent = error instanceof Error ? error.message : "Photo failed.";
      shutter.disabled = false;
    }
  });

  requireElement<HTMLInputElement>("photo-file").addEventListener("change", async (event) => {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    cameraMessage.hidden = false;
    cameraMessage.textContent = "Preparing photograph…";
    try {
      await storeCapturedPhoto(await resizePhotoFile(file));
    } catch (error) {
      cameraMessage.textContent = error instanceof Error ? error.message : "Photo failed.";
    }
  });
}

async function storeCapturedPhoto(photo: Blob): Promise<void> {
  draft = {
    id: crypto.randomUUID(),
    requestTypeId: 1011942,
    photo,
    location: null,
    locationCounty: null,
    violationAddress: "",
    description: "",
    capturedAt: new Date().toISOString(),
    status: "reviewing",
  };
  await repository.saveDraft(draft);
  navigate("review");
}

async function resolveDraftAddress(location: CapturedLocation, announceResult = true): Promise<void> {
  if (!draft || screen !== "review") return;
  const feedback = requireElement<HTMLElement>("address-status");
  const addressInput = requireElement<HTMLInputElement>("violation-address");
  const addressBeforeLookup = addressInput.value;
  feedback.textContent = "Looking up street address…";
  feedback.className = "field-hint address-loading";
  try {
    const geocodedLocation = await reverseGeocode(location);
    if (!draft || screen !== "review" || draft.location !== location) return;
    draft.locationCounty = geocodedLocation.county;
    renderGpsPanel();
    if (addressInput.value !== addressBeforeLookup) {
      await repository.saveDraft(draft);
      feedback.textContent = "Your edited address was kept.";
      feedback.className = "field-hint address-success";
      updateSubmitState();
      return;
    }
    draft.violationAddress = geocodedLocation.address;
    addressInput.value = geocodedLocation.address;
    await repository.saveDraft(draft);
    feedback.textContent = draft.locationCounty === null
      ? COUNTY_NOT_VERIFIED_MESSAGE
      : isLoudounCounty(draft.locationCounty)
        ? "Address found and confirmed in Loudoun County. Verify or edit it before continuing."
        : OUTSIDE_LOUDOUN_MESSAGE;
    feedback.className = isLoudounCounty(draft.locationCounty)
      ? "field-hint address-success"
      : "field-hint address-warning";
    updateSubmitState();
    if (announceResult) announce("Location and address updated.");
  } catch (error) {
    if (!draft || screen !== "review" || draft.location !== location) return;
    feedback.textContent = error instanceof Error ? error.message : "Enter the address manually.";
    feedback.className = "field-hint address-warning";
  }
}

function renderReview(): void {
  if (!draft || !profile) {
    navigate(profile ? "capture" : "onboarding");
    return;
  }
  reviewPhotoUrl = URL.createObjectURL(draft.photo);
  root.innerHTML = `
    <main class="quick-review-page">
      ${appHeader("Ready to submit", true)}
      <section class="quick-review-content">
        <div class="quick-photo-card">
          <img id="photo-preview" alt="Captured sign violation" />
          <button id="retake" class="photo-action" type="button">Retake</button>
        </div>
        <form id="review-form" class="quick-review-form">
          <div id="gps-panel" class="gps-panel"></div>
          <button id="refresh-location" class="text-button compact-retry" type="button">Retry location</button>
          <label class="compact-address">Sign location<input id="violation-address" autocomplete="street-address" required /><span id="address-status" class="field-hint">Getting your current location…</span></label>
          <a class="map-credit" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">Address © OpenStreetMap contributors</a>
          <p id="nearby-report" class="field-hint" role="status" hidden></p>
          <input id="description" type="hidden" />
          <p class="compact-summary"><strong>Photo + location</strong><span id="contact-summary"></span></p>
          <p id="review-feedback" class="feedback" role="alert"></p>
          <div class="submit-dock">
            <div class="submit-actions">
              <button id="reset-capture" class="secondary-button" type="button">Reset</button>
              <button id="submit-report" class="primary-button" type="submit" disabled>Submit report</button>
            </div>
            <span>Your report, photo, and location go directly to Loudoun County.</span>
          </div>
        </form>
      </section>
    </main>
  `;
  requireElement<HTMLImageElement>("photo-preview").src = reviewPhotoUrl;
  requireElement<HTMLInputElement>("violation-address").value = draft.violationAddress;
  requireElement<HTMLTextAreaElement>("description").value = draft.description;
  requireElement<HTMLElement>("contact-summary").textContent =
    `${profile.displayName} · private report`;
  if (draft.status === "uncertain") {
    setFeedback(
      "review-feedback",
      "A previous submission had no confirmation. Check PublicStuff before retrying to avoid a duplicate.",
    );
  } else if (draft.status === "failed") {
    setFeedback("review-feedback", "The previous submission failed. Review the details and retry.");
  }
  renderGpsPanel();
  bindSettingsButton("review");

  requireElement<HTMLButtonElement>("retake").addEventListener("click", async () => {
    await repository.deleteDraft();
    draft = null;
    navigate("capture");
  });
  requireElement<HTMLButtonElement>("reset-capture").addEventListener("click", async () => {
    await repository.deleteDraft();
    draft = null;
    navigate("capture");
  });
  requireElement<HTMLButtonElement>("refresh-location").addEventListener("click", async (event) => {
    await saveReviewFields();
    const button = event.currentTarget as HTMLButtonElement;
    await refreshDraftLocation(button);
  });

  for (const id of ["violation-address", "description"]) {
    requireElement<HTMLInputElement | HTMLTextAreaElement>(id).addEventListener("input", () => {
      if (draftSaveTimer !== null) window.clearTimeout(draftSaveTimer);
      draftSaveTimer = window.setTimeout(() => void saveReviewFields(), 250);
      updateSubmitState();
    });
  }

  requireElement<HTMLFormElement>("review-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    if (!form.reportValidity()) return;
    await saveReviewFields();
    if (
      draft!.status === "uncertain" &&
      !window.confirm(
        "PublicStuff may already have received this report. Check your account first. Retry anyway?",
      )
    ) {
      return;
    }
    const button = requireElement<HTMLButtonElement>("submit-report");
    setBusy(button, true, "Submitting…");
    setFeedback("review-feedback", "");
    try {
      draft!.status = "uncertain";
      await repository.saveDraft(draft!);
      const location = draft!.location;
      const account = profile!.publicStuffEmail.trim().toLowerCase();
      receipt = await submitReport(profile!, draft!);
      if (location) {
        void repository.saveReportHistoryEntry(account, {
          latitude: location.latitude,
          longitude: location.longitude,
          submittedAt: receipt.submittedAt,
        }).catch(() => { /* History is optional. */ });
      }
      await repository.deleteDraft();
      draft = null;
      navigate("success");
    } catch (error) {
      if (draft) {
        draft.status = error instanceof SubmissionError && error.kind === "uncertain" ? "uncertain" : "failed";
        await repository.saveDraft(draft);
      }
      setFeedback(
        "review-feedback",
        error instanceof SubmissionError ? error.message : "The report could not be submitted. Please try again.",
      );
    } finally {
      setBusy(button, false, "");
    }
  });

  updateSubmitState();
  if (!draft.location) void refreshDraftLocation();
  else if (!draft.violationAddress || !draft.locationCounty) void resolveDraftAddress(draft.location, false);
}

async function refreshDraftLocation(button?: HTMLButtonElement): Promise<void> {
  if (!draft || screen !== "review") return;
  if (button) setBusy(button, true, "Finding GPS…");
  const panel = requireElement<HTMLElement>("gps-panel");
  panel.className = "gps-panel gps-missing";
  panel.innerHTML = '<strong>Getting current location…</strong><span>Keep the phone near the sign.</span>';
  setFeedback("review-feedback", "");
  updateSubmitState();
  try {
    draft.location = await getCurrentLocation();
    draft.locationCounty = null;
    draft.violationAddress = "";
    await repository.saveDraft(draft);
    renderGpsPanel();
    await resolveDraftAddress(draft.location, true);
  } catch (error) {
    setFeedback(
      "review-feedback",
      error instanceof Error ? error.message : "Could not update location.",
    );
    renderGpsPanel();
  } finally {
    if (button) setBusy(button, false, "");
    updateSubmitState();
  }
}

function updateSubmitState(): void {
  const button = document.getElementById("submit-report") as HTMLButtonElement | null;
  const address = document.getElementById("violation-address") as HTMLInputElement | null;
  if (button) button.disabled = !draft?.location || !isLoudounCounty(draft.locationCounty ?? null) || !address?.value.trim();
}

async function renderNearbyReport(): Promise<void> {
  const notice = requireElement<HTMLElement>("nearby-report");
  const location = draft?.location;
  const account = profile?.publicStuffEmail.trim().toLowerCase();
  notice.hidden = true;
  if (!location || !account) return;

  try {
    const history = await repository.getReportHistory(account);
    if (!notice.isConnected || draft?.location !== location ||
        profile?.publicStuffEmail.trim().toLowerCase() !== account) return;
    const latest = latestNearbyReport(location, history);
    if (!latest) return;
    const date = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(latest.submittedAt));
    notice.textContent = `You last reported a sign within 500 ft on ${date}.`;
    notice.hidden = false;
  } catch {
    // History can be unavailable while the report form is still usable.
  }
}

function renderGpsPanel(): void {
  void renderNearbyReport();
  const panel = requireElement<HTMLElement>("gps-panel");
  if (!draft?.location) {
    panel.className = "gps-panel gps-missing";
    panel.innerHTML = "<strong>Location unavailable</strong><span>Retry to enable submission.</span>";
    return;
  }
  if (!draft.locationCounty) {
    panel.className = "gps-panel gps-missing";
    panel.innerHTML = `<strong>County not confirmed</strong><span>${COUNTY_NOT_VERIFIED_MESSAGE}</span>`;
    return;
  }
  if (!isLoudounCounty(draft.locationCounty)) {
    panel.className = "gps-panel gps-missing";
    panel.innerHTML = `<strong>Outside Loudoun County</strong><span>${OUTSIDE_LOUDOUN_MESSAGE}</span>`;
    return;
  }
  const quality = locationQuality(draft.location.accuracyMeters);
  panel.className = `gps-panel gps-${quality}`;
  panel.replaceChildren();
  const strong = document.createElement("strong");
  strong.textContent = formatCoordinates(draft.location);
  const detail = document.createElement("span");
  detail.textContent = `Accuracy ±${draft.location.accuracyMeters} m${quality === "warning" ? " · verify carefully" : ""}`;
  panel.append(strong, detail);
}

async function saveReviewFields(): Promise<void> {
  if (!draft || screen !== "review") return;
  draft.violationAddress = requireElement<HTMLInputElement>("violation-address").value.trim();
  draft.description = requireElement<HTMLTextAreaElement>("description").value.trim();
  await repository.saveDraft(draft);
}

function renderSettings(): void {
  if (!profile) {
    navigate("onboarding");
    return;
  }
  root.innerHTML = `
    <main class="page settings-page">
      ${appHeader("Settings")}
      <form id="profile-form" class="form-card">
        <fieldset>
          <legend>Complaint contact information</legend>
          <label>First and last name<input id="settings-name" autocomplete="name" required /></label>
          <label>Complainant address<textarea id="settings-address" autocomplete="street-address" rows="2" required></textarea></label>
          <label>Email<input id="settings-email" type="email" autocomplete="email" required /></label>
          <label>Phone<input id="settings-phone" type="tel" autocomplete="tel" required /></label>
          <label>Keep contact information private?
            <select id="settings-disclosure"><option value="Yes">Yes</option><option value="No">No</option></select>
          </label>
        </fieldset>
        <button class="primary-button" type="submit">Save contact information</button>
      </form>
      <form id="reconnect-form" class="form-card">
        <fieldset>
          <legend>Reconnect PublicStuff</legend>
          <label>Account email<input id="settings-account-email" type="email" autocomplete="username" required /></label>
          <label>Password<input id="settings-password" type="password" autocomplete="current-password" required /></label>
          <p class="field-help">The password is never stored.</p>
        </fieldset>
        <p id="settings-feedback" class="feedback" role="alert"></p>
        <button id="reconnect" class="secondary-button" type="submit">Sign in again</button>
      </form>
      <section class="settings-actions">
        <a href="${OFFICIAL_FORM}" target="_blank" rel="noreferrer">Open official Loudoun form</a>
        <button id="reset-app" class="danger-button" type="button">Reset all app data</button>
      </section>
      <button id="settings-back" class="text-button" type="button">Back</button>
    </main>
  `;
  requireElement<HTMLInputElement>("settings-name").value = profile.displayName;
  requireElement<HTMLTextAreaElement>("settings-address").value = profile.contactAddress;
  requireElement<HTMLInputElement>("settings-email").value = profile.email;
  requireElement<HTMLInputElement>("settings-phone").value = profile.phone;
  requireElement<HTMLSelectElement>("settings-disclosure").value = profile.contactDisclosure;
  requireElement<HTMLInputElement>("settings-account-email").value = profile.publicStuffEmail;

  requireElement<HTMLFormElement>("profile-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!(event.currentTarget as HTMLFormElement).reportValidity()) return;
    profile = {
      ...profile!,
      displayName: requireElement<HTMLInputElement>("settings-name").value.trim(),
      contactAddress: requireElement<HTMLTextAreaElement>("settings-address").value.trim(),
      email: requireElement<HTMLInputElement>("settings-email").value.trim(),
      phone: requireElement<HTMLInputElement>("settings-phone").value.trim(),
      contactDisclosure: requireElement<HTMLSelectElement>("settings-disclosure").value as
        | "Yes"
        | "No",
      updatedAt: new Date().toISOString(),
    };
    await repository.saveProfile(profile);
    announce("Contact information saved.");
  });

  requireElement<HTMLFormElement>("reconnect-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!(event.currentTarget as HTMLFormElement).reportValidity()) return;
    const button = requireElement<HTMLButtonElement>("reconnect");
    const email = requireElement<HTMLInputElement>("settings-account-email");
    const password = requireElement<HTMLInputElement>("settings-password");
    setBusy(button, true, "Signing in…");
    setFeedback("settings-feedback", "");
    try {
      const session = await authenticatePublicStuff(email.value.trim(), password.value);
      profile = {
        ...profile!,
        publicStuffEmail: email.value.trim(),
        publicStuffApiKey: session.apiKey,
        updatedAt: new Date().toISOString(),
      };
      password.value = "";
      await repository.saveProfile(profile);
      setFeedback("settings-feedback", "PublicStuff reconnected.", "success");
    } catch (error) {
      password.value = "";
      setFeedback(
        "settings-feedback",
        error instanceof AuthenticationError ? error.message : "Could not reconnect.",
      );
    } finally {
      setBusy(button, false, "");
    }
  });

  requireElement<HTMLButtonElement>("settings-back").addEventListener("click", () =>
    navigate(previousScreen),
  );
  requireElement<HTMLButtonElement>("reset-app").addEventListener("click", async () => {
    if (!window.confirm("Delete contact details, session, and pending photograph from this phone?")) {
      return;
    }
    await repository.clearAll();
    if ("caches" in window) {
      await Promise.all((await caches.keys()).map((key) => caches.delete(key)));
    }
    profile = null;
    draft = null;
    receipt = null;
    navigate("onboarding");
  });
}

function renderSuccess(): void {
  root.innerHTML = `
    <main class="page success-page">
      ${appHeader("Report submitted")}
      <section class="success-card">
        <div class="success-icon" aria-hidden="true">✓</div>
        <p class="kicker">Received by PublicStuff</p>
        <h2>Loudoun County received your report.</h2>
        <p>The pending photograph was removed from this device after PublicStuff confirmed the submission.</p>
        <dl><div><dt>Request ID</dt><dd id="receipt-id"></dd></div></dl>
        <button id="capture-another" class="primary-button" type="button">Report another sign</button>
      </section>
    </main>
  `;
  requireElement<HTMLElement>("receipt-id").textContent = receipt?.requestId ?? "Unknown";
  requireElement<HTMLButtonElement>("capture-another").addEventListener("click", () =>
    navigate("capture"),
  );
}

function render(): void {
  switch (screen) {
    case "onboarding":
      renderOnboarding();
      break;
    case "splash":
      renderSplash();
      break;
    case "capture":
      renderCapture();
      break;
    case "review":
      renderReview();
      break;
    case "settings":
      renderSettings();
      break;
    case "success":
      renderSuccess();
      break;
  }
}

async function registerServiceWorker(): Promise<void> {
  if (!("serviceWorker" in navigator) || !import.meta.env.PROD) return;
  try {
    await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, {
      scope: import.meta.env.BASE_URL,
    });
  } catch {
    // The app remains usable online if service worker registration fails.
  }
}

function resumeCamera(): void {
  if (
    screen === "capture" &&
    !cameraSession &&
    !cameraStarting &&
    document.visibilityState === "visible"
  ) {
    renderCapture();
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") stopCamera();
  else resumeCamera();
});
window.addEventListener("pagehide", stopCamera);
window.addEventListener("pageshow", resumeCamera);

async function boot(): Promise<void> {
  try {
    const [savedProfile, savedDraft, hasSeenSplash] = await Promise.all([
      repository.getProfile(),
      repository.getDraft(),
      repository.hasSeenSplash(),
    ]);
    profile = savedProfile;
    draft = savedDraft;
    screen = hasSeenSplash ? (draft ? "review" : profile ? "capture" : "onboarding") : "splash";
    render();
    void registerServiceWorker();
  } catch (error) {
    root.innerHTML = `
      <main class="fatal-screen"><h1>Local storage unavailable</h1><p id="fatal-message"></p><button onclick="location.reload()">Retry</button></main>
    `;
    requireElement<HTMLElement>("fatal-message").textContent =
      error instanceof Error ? error.message : "KLB: Roadside could not start.";
  }
}

void boot();
