import { supabase } from './lib/supabaseClient.js';
import { loadBookings, saveBooking, saveWaitlist } from './lib/api.js';
import { buildVisibleDates, combineDateTime, formatDateKey, formatLocalDateTime } from './lib/date.js';
import { canBookAt, buildDayBlocks, getEnabledDurations } from './lib/slotBuilder.js';
import { escapeHtml, fmtDateLabel, fmtTime } from './lib/format.js';
import { normalizeBookings } from './lib/bookings.js';
import { normalizeBenches } from './lib/benches.js';
import { normalizeBlockedPeriods } from './lib/blockedPeriods.js';
import { shouldRefresh } from './lib/refreshPolicy.js';
import { removeById, upsertById } from './lib/stateUpdates.js';

const el = {
  board: document.getElementById('board'),
  loading: document.getElementById('loading'),
  error: document.getElementById('error'),
  empty: document.getElementById('empty'),
  msg: document.getElementById('message'),
  rangeLabel: document.getElementById('rangeLabel'),
  benchFilter: document.getElementById('benchFilter'),
  bookingDialog: document.getElementById('bookingDialog'),
  bookingForm: document.getElementById('bookingForm'),
  bookingMeta: document.getElementById('bookingMeta'),
  durationSelect: document.getElementById('durationSelect'),
  bookingFormError: document.getElementById('bookingFormError'),
  saveBooking: document.getElementById('saveBooking'),
  cancelBooking: document.getElementById('cancelBooking'),
  adhocForm: document.getElementById('adhocForm'),
  adhocList: document.getElementById('adhocList'),
  deleteDialog: document.getElementById('deleteDialog'),
  deleteForm: document.getElementById('deleteForm'),
  deleteMeta: document.getElementById('deleteMeta'),
  cancelDelete: document.getElementById('cancelDelete'),
  refreshBoard: document.getElementById('refreshBoard')
};

const state = {
  settings: null,
  benches: [],
  bookings: [],
  blockedPeriods: [],
  waitlist: [],
  selectedBench: 'all',
  pendingSlot: null,
  pendingDelete: null,
  isSavingBooking: false
};

const BOARD_REFRESH_INTERVAL_MS = 120_000;
let isLoadingData = false;
let lastSuccessfulLoad = 0;

function setMessage(text, type = 'info') {
  if (!text) {
    el.msg.classList.add('hidden');
    el.msg.textContent = '';
    return;
  }
  el.msg.className = `message ${type}`;
  el.msg.textContent = text;
}

function setLoading(isLoading) {
  el.loading.classList.toggle('hidden', !isLoading);
}

function setBookingFormError(text) {
  if (!text) {
    el.bookingFormError.textContent = '';
    el.bookingFormError.classList.add('hidden');
    return;
  }

  el.bookingFormError.textContent = text;
  el.bookingFormError.classList.remove('hidden');
}

function setBookingSaving(isSaving) {
  state.isSavingBooking = isSaving;
  el.saveBooking.disabled = isSaving;
  el.saveBooking.textContent = isSaving ? 'Saving…' : 'Save booking';
}

function mergeBookingIntoBoard(booking) {
  if (!booking?.id) return;
  state.bookings = normalizeBookings(upsertById(state.bookings, booking));
  renderBoard();
}

function isMissingWaitlistTable(error) {
  const message = String(error?.message || '').toLowerCase();
  return message.includes('does not exist') || message.includes('could not find the table');
}

async function loadConfiguration() {
  const [settingsRes, benchesRes, blockedRes] = await Promise.all([
    supabase.from('app_settings').select('*').limit(1).single(),
    supabase.from('benches').select('*').order('display_order', { ascending: true }),
    supabase.from('blocked_periods').select('*').order('start_time', { ascending: true })
  ]);

  const error = [settingsRes, benchesRes, blockedRes].find((result) => result.error)?.error;
  if (error) throw error;

  state.settings = settingsRes.data;
  state.benches = normalizeBenches(benchesRes.data).filter((bench) => bench.active);
  state.blockedPeriods = normalizeBlockedPeriods(blockedRes.data);
  renderBenchFilter();
}

async function refreshDynamicData() {
  if (isLoadingData) return;
  isLoadingData = true;
  setLoading(true);
  el.error.classList.add('hidden');

  try {
    const visibleDates = buildVisibleDates({
      daysAhead: Number(state.settings.booking_days_ahead || 5),
      weekendsEnabled: Boolean(state.settings.weekends_enabled)
    });
    const bookingRange = {
      from: formatDateKey(visibleDates[0]),
      to: formatDateKey(visibleDates.at(-1))
    };
    const [bookingsRes, waitlistRes] = await Promise.all([
      loadBookings(bookingRange),
      supabase
        .from('bench_waitlist')
        .select('*')
        .is('completed_at', null)
        .order('requested_at', { ascending: true })
    ]);

    state.bookings = normalizeBookings(bookingsRes);
    state.waitlist = waitlistRes.error ? [] : (waitlistRes.data || []);

    if (waitlistRes.error && !isMissingWaitlistTable(waitlistRes.error)) {
      throw waitlistRes.error;
    }

    renderAdhocList();
    renderBoard();
    lastSuccessfulLoad = Date.now();
  } catch (err) {
    el.error.classList.remove('hidden');
    el.error.textContent = `Could not load booking board: ${err.message}`;
  } finally {
    isLoadingData = false;
    setLoading(false);
  }
}

async function bootstrap() {
  setLoading(true);
  el.error.classList.add('hidden');
  try {
    await loadConfiguration();
    await refreshDynamicData();
  } catch (err) {
    el.error.classList.remove('hidden');
    el.error.textContent = `Could not load booking board: ${err.message}`;
    setLoading(false);
  }
}

function renderAdhocList() {
  if (!el.adhocList) return;
  if (!state.waitlist.length) {
    el.adhocList.innerHTML = '<p class="muted">No pending adhoc requests.</p>';
    return;
  }

  el.adhocList.innerHTML = state.waitlist.map((item) => `
    <article class="event">
      <strong>${escapeHtml(item.requested_by || 'Unknown')}</strong>
      <span>${escapeHtml(item.specialties || 'General')}</span>
      <small>~${Number(item.duration_minutes || 0)} min</small>
    </article>
  `).join('');
}

function renderBenchFilter() {
  const options = [{ id: 'all', name: 'All benches' }, ...state.benches];
  el.benchFilter.innerHTML = options
    .map((b) => `<option value="${b.id}">${escapeHtml(b.name)}</option>`)
    .join('');
  el.benchFilter.value = state.selectedBench;
}

function renderBoard() {
  if (!state.settings || state.benches.length === 0) {
    el.empty.classList.remove('hidden');
    el.board.innerHTML = '';
    return;
  }
  el.empty.classList.add('hidden');

  const dates = buildVisibleDates({
    daysAhead: Number(state.settings.booking_days_ahead || 5),
    weekendsEnabled: Boolean(state.settings.weekends_enabled)
  });

  const visibleBenches = state.selectedBench === 'all'
    ? state.benches
    : state.benches.filter((b) => String(b.id) === state.selectedBench);

  if (dates.length === 0 || visibleBenches.length === 0) {
    el.empty.classList.remove('hidden');
    el.board.innerHTML = '';
    return;
  }

  el.rangeLabel.textContent = `${fmtDateLabel(dates[0])} → ${fmtDateLabel(dates.at(-1))}`;

  const html = dates.map((date) => {
    const dateKey = formatDateKey(date);
    const benchCols = visibleBenches.map((bench) => renderBenchDayColumn(dateKey, bench)).join('');

    return `
      <article class="day-card panel">
        <h2>${fmtDateLabel(date)}</h2>
        <div class="bench-grid">${benchCols}</div>
      </article>
    `;
  }).join('');

  el.board.innerHTML = html;
  bindBoardActions(dates);
}

function renderBenchDayColumn(dateKey, bench) {
  const day = buildDayBlocks({
    dateKey,
    benchId: bench.id,
    bookings: state.bookings,
    blockedPeriods: state.blockedPeriods,
    settings: state.settings
  });

  const times = day.slots.map((slot) => {
    const classes = ['slot', slot.status];
    const click = slot.status === 'free'
      ? `data-action="open-book" data-bench="${bench.id}" data-date="${dateKey}" data-time="${fmtTime(slot.start)}"`
      : '';

    return `<button class="${classes.join(' ')}" ${click}><span>${fmtTime(slot.start)}</span></button>`;
  }).join('');

  const blocks = day.blocks
    .filter((block) => block.kind === 'booked')
    .map((block) => {
      const b = block.booking;
      const notes = String(b.notes || '').trim();
      return `
      <button class="event booked" data-action="delete-booking" data-booking="${b.id}">
        <strong>${escapeHtml(b.booked_by)}</strong>
        <span>${escapeHtml(b.specialties)}</span>
        <small>${fmtTime(b.start_at)}–${fmtTime(b.end_at)}</small>
        ${notes ? `<span class="booking-notes"><span aria-hidden="true">💬</span> ${escapeHtml(notes)}</span>` : ''}
      </button>`;
    }).join('');

  return `
    <section class="bench-column">
      <h3>${escapeHtml(bench.name)}</h3>
      <div class="bench-stack">
        <div class="slot-grid">${times}</div>
        <div class="events-stack">${blocks || '<p class="muted">No bookings</p>'}</div>
      </div>
    </section>
  `;
}

function bindBoardActions(dates) {
  el.board.querySelectorAll('[data-action="open-book"]').forEach((button) => {
    button.addEventListener('click', () => {
      const benchId = parseBenchId(button.dataset.bench);
      const dateKey = button.dataset.date;
      const time = button.dataset.time;
      openBookingDialog({ benchId, dateKey, time });
    });
  });

  el.board.querySelectorAll('[data-action="delete-booking"]').forEach((button) => {
    button.addEventListener('click', () => {
      const booking = state.bookings.find((b) => String(b.id) === button.dataset.booking);
      if (!booking) return;
      state.pendingDelete = booking;
      el.deleteMeta.textContent = `${booking.booked_by} (${fmtTime(booking.start_at)}–${fmtTime(booking.end_at)})`;
      el.deleteDialog.showModal();
    });
  });
}

function openBookingDialog({ benchId, dateKey, time }) {
  state.pendingSlot = { benchId, dateKey, time };
  const bench = state.benches.find((b) => b.id === benchId);
  el.bookingMeta.textContent = `${bench?.name || 'Bench'} • ${dateKey} ${time}`;

  const durations = getEnabledDurations(state.settings);
  const defaultDuration = durations.find((minutes) => minutes >= 30) ?? durations[0];
  el.durationSelect.innerHTML = durations.map((minutes) => (
    `<option value="${minutes}"${minutes === defaultDuration ? ' selected' : ''}>${minutes} min</option>`
  )).join('');

  el.bookingForm.reset();
  setBookingFormError('');
  setBookingSaving(false);
  el.bookingDialog.showModal();
}

function parseBenchId(rawBenchId) {
  if (typeof rawBenchId !== 'string') return rawBenchId;
  const trimmed = rawBenchId.trim();
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

async function createBooking(formData) {
  const slot = state.pendingSlot;
  if (!slot) throw new Error('No booking slot selected.');

  const duration = Number(formData.get('duration_minutes'));
  const start = combineDateTime(slot.dateKey, slot.time);
  const end = new Date(start.getTime() + (duration * 60000));
  const workEnd = combineDateTime(slot.dateKey, state.settings.default_end_time);

  const day = buildDayBlocks({
    dateKey: slot.dateKey,
    benchId: slot.benchId,
    bookings: state.bookings,
    blockedPeriods: state.blockedPeriods,
    settings: state.settings
  });

  if (!canBookAt({ start, durationMins: duration, staticBlocks: day.blocks, workEnd })) {
    throw new Error('That duration is not available at this start time.');
  }

  const payload = {
    bench_id: slot.benchId,
    booked_by: formData.get('booked_by'),
    specialties: formData.get('specialties'),
    notes: formData.get('notes'),
    start_at: formatLocalDateTime(start),
    end_at: formatLocalDateTime(end)
  };

  const result = await saveBooking({ action: 'create', booking: payload });

  setMessage('Booking created.', 'success');
  mergeBookingIntoBoard(result.booking);
}

async function handleBookingSave() {
  if (state.isSavingBooking) return;
  setBookingFormError('');

  if (!el.bookingForm.reportValidity()) {
    setBookingFormError('Please complete all required fields before saving.');
    return;
  }

  setBookingSaving(true);

  try {
    await createBooking(new FormData(el.bookingForm));
    el.bookingDialog.close();
  } catch (err) {
    await refreshDynamicData();
    if (String(err.message || '').toLowerCase().includes('slot was just booked')) {
      // Replace the stale board immediately so the conflicting booking is
      // visible instead of continuing to present the slot as free.
      mergeBookingIntoBoard(err.responseData?.conflicting_booking);
    }
    const message = `Booking failed: ${err.message}`;
    setBookingFormError(message);
    setMessage(message, 'error');
  } finally {
    setBookingSaving(false);
  }
}

async function deleteBooking() {
  if (!state.pendingDelete) return;
  await saveBooking({ action: 'delete', id: state.pendingDelete.id });
  setMessage('Booking deleted.', 'success');
  state.bookings = removeById(state.bookings, state.pendingDelete.id);
  renderBoard();
}

async function addAdhocRequest() {
  if (!el.adhocForm?.reportValidity()) return;
  const formData = new FormData(el.adhocForm);
  const result = await saveWaitlist({
    action: 'create',
    entry: {
      requested_by: formData.get('requested_by'),
      specialties: formData.get('specialties'),
      notes: formData.get('notes'),
      duration_minutes: Number(formData.get('duration_minutes'))
    }
  });
  el.adhocForm.reset();
  setMessage('Added to adhoc call queue.', 'success');
  if (result.entry) {
    state.waitlist = upsertById(state.waitlist, result.entry);
    renderAdhocList();
  }
}

el.benchFilter.addEventListener('change', (event) => {
  state.selectedBench = event.target.value;
  renderBoard();
});

el.bookingForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  await handleBookingSave();
});

el.saveBooking.addEventListener('click', async () => {
  await handleBookingSave();
});

el.cancelBooking.addEventListener('click', () => el.bookingDialog.close());
el.cancelDelete.addEventListener('click', () => el.deleteDialog.close());
el.refreshBoard?.addEventListener('click', refreshDynamicData);

window.setInterval(() => {
  if (!state.isSavingBooking && shouldRefresh({
    visibilityState: document.visibilityState,
    isLoading: isLoadingData,
    lastSuccessfulLoad,
    refreshIntervalMs: BOARD_REFRESH_INTERVAL_MS
  })) {
    refreshDynamicData();
  }
}, BOARD_REFRESH_INTERVAL_MS);

document.addEventListener('visibilitychange', () => {
  if (shouldRefresh({
    visibilityState: document.visibilityState,
    isLoading: isLoadingData,
    lastSuccessfulLoad,
    refreshIntervalMs: BOARD_REFRESH_INTERVAL_MS
  })) refreshDynamicData();
});

el.deleteForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await deleteBooking();
    el.deleteDialog.close();
  } catch (err) {
    setMessage(`Delete failed: ${err.message}`, 'error');
    await refreshDynamicData();
  }
});

el.adhocForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await addAdhocRequest();
  } catch (err) {
    setMessage(`Could not add adhoc request: ${err.message}`, 'error');
    await refreshDynamicData();
  }
});

bootstrap();
