import { supabase } from './lib/supabaseClient.js';
import {
  deleteHistoricalBookings,
  saveBench,
  saveBlockedPeriod,
  updateSettings,
  verifyAdminPin
} from './lib/api.js';
import { escapeHtml } from './lib/format.js';
import { createBenchPayload, normalizeBenches } from './lib/benches.js';
import { normalizeBlockedPeriod, normalizeBlockedPeriods } from './lib/blockedPeriods.js';
import { removeById, upsertById } from './lib/stateUpdates.js';
import { BOOKING_DURATIONS } from './lib/slotBuilder.js';

const el = {
  message: document.getElementById('adminMessage'),
  pinSection: document.getElementById('pinSection'),
  pinForm: document.getElementById('pinForm'),
  pinInput: document.getElementById('pinInput'),
  main: document.getElementById('adminMain'),
  settingsForm: document.getElementById('settingsForm'),
  benchesList: document.getElementById('benchesList'),
  blockedList: document.getElementById('blockedList'),
  addBench: document.getElementById('addBench'),
  addBlocked: document.getElementById('addBlocked'),
  deleteHistoricalBookings: document.getElementById('deleteHistoricalBookings'),
  refresh: document.getElementById('refreshAdmin')
};

const state = {
  settings: null,
  benches: [],
  blockedPeriods: [],
  adminPin: ''
};

function parseId(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return /^-?\d+$/.test(text) ? Number(text) : text;
}

function flash(text, type = 'info') {
  el.message.className = `message ${type}`;
  el.message.textContent = text;
  el.message.classList.remove('hidden');
}

async function loadAdminData() {
  const [settingsRes, benchesRes, blockedRes] = await Promise.all([
    supabase.from('app_settings').select('*').limit(1).single(),
    supabase.from('benches').select('*').order('display_order', { ascending: true }),
    supabase.from('blocked_periods').select('*').order('start_time', { ascending: true })
  ]);

  if (settingsRes.error) throw settingsRes.error;
  if (benchesRes.error) throw benchesRes.error;
  if (blockedRes.error) throw blockedRes.error;

  state.settings = settingsRes.data;
  state.benches = normalizeBenches(benchesRes.data);
  state.blockedPeriods = normalizeBlockedPeriods(blockedRes.data);
  renderAll();
}

function renderAll() {
  renderSettings();
  renderBenches();
  renderBlocked();
}

function renderSettings() {
  const s = state.settings;
  const durationCheckboxes = BOOKING_DURATIONS.filter((minutes) => `allow_${minutes}` in s).map((minutes) => {
    const key = `allow_${minutes}`;
    const checked = s[key] !== false;
    return `<label class="checkbox"><input type="checkbox" name="${key}" ${checked ? 'checked' : ''} />Allow ${minutes} min bookings</label>`;
  }).join('');

  el.settingsForm.innerHTML = `
    <label>Days visible
      <input type="number" name="booking_days_ahead" value="${escapeHtml(String(s.booking_days_ahead ?? ''))}" min="1" required />
    </label>
    <label>Default day start
      <input type="time" name="default_start_time" value="${escapeHtml(String(s.default_start_time ?? ''))}" step="900" required />
    </label>
    <label>Default day end
      <input type="time" name="default_end_time" value="${escapeHtml(String(s.default_end_time ?? ''))}" step="900" required />
    </label>
    <label>Slot interval
      <select name="slot_interval_minutes" required>
        ${[15, 30, 60].map((minutes) => `<option value="${minutes}" ${Number(s.slot_interval_minutes) === minutes ? 'selected' : ''}>${minutes} minutes</option>`).join('')}
      </select>
    </label>
    ${durationCheckboxes}
    <label class="checkbox"><input type="checkbox" name="weekends_enabled" ${s.weekends_enabled ? 'checked' : ''} />Allow weekends</label>
    <button class="btn primary" type="submit">Save settings</button>
  `;
}

function benchRow(bench) {
  return `
    <form class="row" data-bench-id="${bench.id}">
      <input name="name" value="${escapeHtml(bench.name)}" required />
      <input name="display_order" type="number" value="${bench.display_order ?? 0}" />
      <label class="checkbox"><input type="checkbox" name="active" ${bench.active ? 'checked' : ''} />active</label>
      <button class="btn" type="submit">Save</button>
      <button class="btn danger" type="button" data-delete-bench="${bench.id}">Delete</button>
    </form>
  `;
}

function renderBenches() {
  el.benchesList.innerHTML = state.benches.map(benchRow).join('') || '<p class="muted">No benches.</p>';

  el.benchesList.querySelectorAll('form[data-bench-id]').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const id = parseId(form.dataset.benchId);
      const data = new FormData(form);
      try {
        const result = await saveBench({
          action: 'upsert',
          bench: createBenchPayload({
            id,
            name: data.get('name'),
            display_order: Number(data.get('display_order') || 0),
            _activeKey: state.benches.find((b) => String(b.id) === String(id))?._activeKey || 'active'
          }, data.get('active') === 'on')
        });
        state.benches = normalizeBenches(upsertById(state.benches, result.bench));
        flash('Bench updated.', 'success');
        renderBenches();
        renderBlocked();
      } catch (err) {
        flash(`Bench save failed: ${err.message}`, 'error');
        await loadAdminData();
      }
    });
  });

  el.benchesList.querySelectorAll('[data-delete-bench]').forEach((button) => {
    button.addEventListener('click', async () => {
      if (!confirm('Delete this bench?')) return;
      try {
        const result = await saveBench({ action: 'delete', id: parseId(button.dataset.deleteBench) });
        state.benches = removeById(state.benches, result.id);
        flash('Bench deleted.', 'success');
        renderBenches();
        renderBlocked();
      } catch (err) {
        flash(`Bench delete failed: ${err.message}`, 'error');
        await loadAdminData();
      }
    });
  });
}

function blockedRow(block) {
  return `
    <form class="row" data-block-id="${block.id}">
      <select name="block_type">
        <option value="date" ${block.block_type === 'date' ? 'selected' : ''}>One-off date</option>
        <option value="weekday" ${block.block_type === 'weekday' ? 'selected' : ''}>Recurring every day</option>
      </select>
      <input type="date" name="block_date" value="${escapeHtml(block.block_date || '')}" />
      <select name="bench_id">
        <option value="">All benches</option>
        ${state.benches.map((b) => `<option value="${b.id}" ${String(block.bench_id) === String(b.id) ? 'selected' : ''}>${escapeHtml(b.name)}</option>`).join('')}
      </select>
      <input name="start_time" type="time" value="${block.start_time}" step="900" required />
      <input name="end_time" type="time" value="${block.end_time}" step="900" required />
      <input name="reason" placeholder="Reason" value="${escapeHtml(block.reason || '')}" />
      <button class="btn" type="submit">Save</button>
      <button class="btn danger" type="button" data-delete-block="${block.id}">Delete</button>
    </form>
  `;
}

function renderBlocked() {
  el.blockedList.innerHTML = state.blockedPeriods.map(blockedRow).join('') || '<p class="muted">No blocked periods.</p>';

  el.blockedList.querySelectorAll('form[data-block-id]').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const id = parseId(form.dataset.blockId);
      const data = new FormData(form);
      try {
        const result = await saveBlockedPeriod({
          action: 'upsert',
          blocked: normalizeBlockedPeriod({
            id,
            block_type: data.get('block_type'),
            block_date: data.get('block_date') || null,
            weekday: data.get('block_type') === 'weekday' ? 0 : null,
            bench_id: parseId(data.get('bench_id')),
            start_time: data.get('start_time'),
            end_time: data.get('end_time'),
            reason: data.get('reason') || null
          })
        });
        state.blockedPeriods = normalizeBlockedPeriods(upsertById(state.blockedPeriods, result.blocked));
        flash('Blocked period updated.', 'success');
        renderBlocked();
      } catch (err) {
        flash(`Blocked period save failed: ${err.message}`, 'error');
        await loadAdminData();
      }
    });
  });

  el.blockedList.querySelectorAll('[data-delete-block]').forEach((button) => {
    button.addEventListener('click', async () => {
      if (!confirm('Delete blocked period?')) return;
      try {
        const result = await saveBlockedPeriod({ action: 'delete', id: parseId(button.dataset.deleteBlock) });
        state.blockedPeriods = removeById(state.blockedPeriods, result.id);
        flash('Blocked period deleted.', 'success');
        renderBlocked();
      } catch (err) {
        flash(`Blocked period delete failed: ${err.message}`, 'error');
        await loadAdminData();
      }
    });
  });
}

el.pinForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await verifyAdminPin(el.pinInput.value);
    state.adminPin = el.pinInput.value;
    el.pinSection.classList.add('hidden');
    el.main.classList.remove('hidden');
    await loadAdminData();
    flash('Admin access granted.', 'success');
  } catch (err) {
    flash(`PIN check failed: ${err.message}`, 'error');
  }
});

el.settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = new FormData(el.settingsForm);
  const payload = {
    booking_days_ahead: Number(data.get('booking_days_ahead')),
    default_start_time: data.get('default_start_time'),
    default_end_time: data.get('default_end_time'),
    slot_interval_minutes: Number(data.get('slot_interval_minutes')),
    weekends_enabled: data.get('weekends_enabled') === 'on'
  };

  BOOKING_DURATIONS.forEach((minutes) => {
    const key = `allow_${minutes}`;
    if (key in state.settings) payload[key] = data.get(key) === 'on';
  });

  try {
    const result = await updateSettings(payload);
    state.settings = result.settings;
    flash('Settings saved.', 'success');
    renderSettings();
  } catch (err) {
    flash(`Settings save failed: ${err.message}`, 'error');
    await loadAdminData();
  }
});

el.addBench.addEventListener('click', async () => {
  try {
    const result = await saveBench({
      action: 'upsert',
      bench: createBenchPayload({
        name: `Bench ${state.benches.length + 1}`,
        display_order: state.benches.length + 1,
        _activeKey: state.benches[0]?._activeKey || 'active'
      }, true)
    });
    state.benches = normalizeBenches(upsertById(state.benches, result.bench));
    flash('Bench added.', 'success');
    renderBenches();
    renderBlocked();
  } catch (err) {
    flash(`Add bench failed: ${err.message}`, 'error');
    await loadAdminData();
  }
});

el.addBlocked.addEventListener('click', async () => {
  try {
    const result = await saveBlockedPeriod({
      action: 'upsert',
      blocked: normalizeBlockedPeriod({
        block_type: 'weekday',
        weekday: 0,
        block_date: null,
        bench_id: null,
        start_time: '12:00',
        end_time: '13:00',
        reason: 'Lunch break'
      })
    });
    state.blockedPeriods = normalizeBlockedPeriods(upsertById(state.blockedPeriods, result.blocked));
    flash('Blocked period added.', 'success');
    renderBlocked();
  } catch (err) {
    flash(`Add blocked period failed: ${err.message}`, 'error');
    await loadAdminData();
  }
});

el.deleteHistoricalBookings.addEventListener('click', async () => {
  if (!confirm('Permanently delete every booking before today? This cannot be undone.')) return;

  el.deleteHistoricalBookings.disabled = true;
  el.deleteHistoricalBookings.textContent = 'Deleting…';

  try {
    const result = await deleteHistoricalBookings(state.adminPin);
    const count = Number(result.deletedCount || 0);
    flash(`${count} historical booking${count === 1 ? '' : 's'} deleted.`, 'success');
  } catch (err) {
    flash(`Historical booking deletion failed: ${err.message}`, 'error');
  } finally {
    el.deleteHistoricalBookings.disabled = false;
    el.deleteHistoricalBookings.textContent = 'Delete historical bookings';
  }
});

el.refresh?.addEventListener('click', async () => {
  if (!state.adminPin) return;
  try {
    await loadAdminData();
    flash('Admin data refreshed.', 'success');
  } catch (err) {
    flash(`Admin refresh failed: ${err.message}`, 'error');
  }
});
