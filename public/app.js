(() => {
  'use strict';

  const state = {
    user: null,
    plan: null,
    profile: null,
    tab: 'feed',
    feedMode: 'latest',
    activeTag: '',
    feedPage: 1,
    posts: [],
    hasMore: false,
    sse: null,
    pendingOtpEmail: '',
    pendingOtpPassword: ''
  };

  const $ = id => document.getElementById(id);

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  async function api(path, options = {}) {
    const isForm = options.body instanceof FormData;
    const headers = isForm ? {} : { 'Content-Type': 'application/json' };
    const res = await fetch(path, {
      credentials: 'include',
      ...options,
      headers: { ...headers, ...(options.headers || {}) }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function openModal(title, html) {
    $('modal-title').textContent = title;
    $('modal-body').innerHTML = html;
    $('modal-backdrop').classList.remove('hidden');
  }

  function closeModal() {
    $('modal-backdrop').classList.add('hidden');
    $('modal-body').innerHTML = '';
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('dc_theme', theme);
  }

  function showView(name) {
    $('landing-view').classList.toggle('hidden', name !== 'landing');
    $('auth-view').classList.toggle('hidden', name !== 'auth');
    $('app-view').classList.toggle('hidden', name !== 'app');
  }

  function switchAuthTab(tabName) {
    document.querySelectorAll('[data-auth-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.authTab === tabName);
    });
    $('form-signin').classList.toggle('hidden', tabName !== 'signin');
    $('form-register').classList.toggle('hidden', tabName !== 'register');
    $('form-forgot').classList.toggle('hidden', tabName !== 'forgot');
    $('auth-feedback').textContent = '';
  }

  function updateNavForUser() {
    const loggedIn = !!state.user;
    $('main-nav').classList.toggle('hidden', !loggedIn);
    $('guest-actions').classList.toggle('hidden', loggedIn);
    $('user-actions').classList.toggle('hidden', !loggedIn);
    $('composer-card').classList.toggle('hidden', !loggedIn);
    $('nav-admin-btn').classList.toggle('hidden', state.user?.role !== 'admin');

    if (loggedIn) {
      $('nav-user-label').textContent = `${state.user.name} (${state.plan?.name || 'Free'})`;
      $('sidebar-summary').innerHTML = `
        <div><strong>${esc(state.user.name)}</strong></div>
        <div class="muted">${esc(state.user.email)}</div>
        <div class="row" style="margin-top:0.6rem;">
          <span class="badge">${esc(state.plan?.name || 'Free')} Plan</span>
          <span class="badge">${Number(state.user.reputation || 0)} Rep</span>
        </div>
      `;
    } else {
      $('sidebar-summary').textContent = 'Sign in to publish posts, vote, and track reputation.';
    }
  }

  function connectNotificationsStream() {
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
    if (!state.user || typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/notifications/stream');
    es.addEventListener('notification', evt => {
      try {
        const n = JSON.parse(evt.data);
        toast(n.message || 'New notification');
        refreshUnreadCount();
      } catch {
        // ignore
      }
    });
    state.sse = es;
  }

  async function refreshUnreadCount() {
    if (!state.user) return;
    try {
      const data = await api('/api/notifications/unread');
      const badge = $('nav-unread-badge');
      badge.textContent = String(data.unread || 0);
      badge.classList.toggle('hidden', !data.unread);
    } catch {
      // ignore
    }
  }

  async function switchTab(tabName) {
    state.tab = tabName;
    document.querySelectorAll('#main-nav .nav-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach(panel => {
      panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    });

    if (tabName === 'feed') await loadFeed(true);
    else if (tabName === 'questions') await loadQuestions();
    else if (tabName === 'profile') await loadProfile();
    else if (tabName === 'membership') await loadMembership();
    else if (tabName === 'security') await loadSecurity();
    else if (tabName === 'notifications') await loadNotifications();
    else if (tabName === 'admin') await loadAdmin();
  }

  function renderPostCard(p) {
    const canEdit = state.user && (state.user.id === p.user_id || state.user.role === 'admin');
    const tagsHtml = (p.tags || [])
      .map(t => `<button type="button" class="tag-chip" data-filter-tag="${esc(t)}">#${esc(t)}</button>`)
      .join(' ');
    const codeHtml = p.code
      ? `<div class="code-wrap">
          <div class="code-header">
            <span>${esc(p.code_language || 'code')}</span>
            <button type="button" class="btn btn-secondary btn-sm" data-copy-code="${esc(p.id)}">Copy</button>
          </div>
          <pre class="code-block" id="code-${esc(p.id)}">${esc(p.code)}</pre>
        </div>`
      : '';
    const imgHtml = p.image ? `<img class="post-image" src="${esc(p.image)}" alt="Post attachment" loading="lazy">` : '';
    const urlHtml = p.project_url
      ? `<div style="margin:0.4rem 0;"><a href="${esc(p.project_url)}" target="_blank" rel="noopener noreferrer">Project Link &rarr;</a></div>`
      : '';

    return `
      <article class="card" data-post-id="${esc(p.id)}">
        <div class="space-between">
          <div>
            <strong>${esc(p.name)}</strong>
            <span class="muted"> &bull; ${esc(new Date(p.created_at).toLocaleString())}</span>
            ${p.is_draft ? '<span class="badge badge-warning">Draft</span>' : ''}
          </div>
          ${
            canEdit
              ? `<div class="row">
                  <button type="button" class="btn btn-secondary btn-sm" data-edit-post="${esc(p.id)}">Edit</button>
                  <button type="button" class="btn btn-danger btn-sm" data-delete-post="${esc(p.id)}">Delete</button>
                </div>`
              : state.user
                ? `<button type="button" class="btn btn-secondary btn-sm" data-report-post="${esc(p.id)}">Report</button>`
                : ''
          }
        </div>
        ${p.title ? `<h3 style="margin:0.5rem 0 0.25rem;">${esc(p.title)}</h3>` : ''}
        <p style="margin:0.5rem 0; white-space:pre-wrap;">${esc(p.content)}</p>
        ${codeHtml}
        ${imgHtml}
        ${urlHtml}
        ${tagsHtml ? `<div class="row" style="margin:0.5rem 0;">${tagsHtml}</div>` : ''}
        <div class="row" style="margin-top:0.75rem;">
          <button type="button" class="btn ${p.liked ? '' : 'btn-secondary'} btn-sm" data-like-post="${esc(p.id)}">Like (${p.likes})</button>
          <button type="button" class="btn btn-secondary btn-sm" data-toggle-comments="${esc(p.id)}">Comments (${p.comments})</button>
          <button type="button" class="btn ${p.bookmarked ? '' : 'btn-secondary'} btn-sm" data-bookmark-post="${esc(p.id)}">Bookmark (${p.bookmarks})</button>
          <button type="button" class="btn btn-secondary btn-sm" data-share-post="${esc(p.id)}">Share (${p.share_count})</button>
        </div>
        <div class="hidden" id="comments-box-${esc(p.id)}" style="margin-top:0.75rem;"></div>
      </article>
    `;
  }

  async function loadTrendingTags() {
    try {
      const data = await api('/api/hashtags/trending');
      const box = $('trending-tags');
      if (!data.hashtags?.length) {
        box.innerHTML = '<span class="muted">No tags yet.</span>';
        return;
      }
      box.innerHTML = data.hashtags
        .map(h => `<button type="button" class="tag-chip" data-filter-tag="${esc(h.name)}">#${esc(h.name)} (${h.count})</button>`)
        .join('');
    } catch {
      // ignore
    }
  }

  async function loadFeed(reset = false) {
    if (reset) {
      state.feedPage = 1;
      state.posts = [];
    }
    const params = new URLSearchParams({
      page: String(state.feedPage),
      limit: '10',
      mode: state.feedMode
    });
    if (state.feedMode === 'trending') params.set('trending', 'true');
    if (state.activeTag) params.set('tag', state.activeTag);

    const pill = $('active-tag-pill');
    if (state.activeTag) {
      pill.textContent = `Tag: #${state.activeTag} (clear)`;
      pill.classList.remove('hidden');
      pill.style.cursor = 'pointer';
    } else {
      pill.classList.add('hidden');
    }

    try {
      const data = await api(`/api/feed?${params.toString()}`);
      state.posts = reset ? data.posts : [...state.posts, ...data.posts];
      state.hasMore = !!data.hasMore;
      const list = $('feed-list');
      list.innerHTML = state.posts.length
        ? state.posts.map(renderPostCard).join('')
        : '<div class="card empty-state">No posts match this view yet.</div>';
      $('btn-load-more').classList.toggle('hidden', !state.hasMore);
      loadTrendingTags();
    } catch (err) {
      $('feed-list').innerHTML = `<div class="card empty-state">${esc(err.message)}</div>`;
    }
  }

  async function loadComments(postId) {
    const box = $(`comments-box-${postId}`);
    box.classList.remove('hidden');
    const data = await api(`/api/posts/${postId}/comments`);
    const items = (data.comments || [])
      .map(
        c => `
        <div class="comment-item ${c.parent_id ? 'comment-reply' : ''}">
          <div class="space-between">
            <strong>${esc(c.name)}</strong>
            <span class="muted">${esc(new Date(c.created_at).toLocaleString())}</span>
          </div>
          <div>${esc(c.content)}</div>
        </div>`
      )
      .join('');
    box.innerHTML = `
      ${items || '<div class="muted">No comments yet.</div>'}
      ${
        state.user
          ? `<form data-comment-form="${esc(postId)}" class="row" style="margin-top:0.5rem;">
              <input type="text" class="input" placeholder="Write a comment..." required style="flex:1;">
              <button type="submit" class="btn btn-sm">Reply</button>
            </form>`
          : ''
      }
    `;
  }

  async function loadQuestions() {
    const data = await api('/api/questions');
    const list = $('questions-list');
    list.innerHTML = (data.questions || []).length
      ? data.questions
          .map(
            q => `
          <div class="card">
            <div class="space-between">
              <h3 style="margin:0;">${esc(q.title)}</h3>
              <span class="badge">${Number(q.score || 0)} votes &bull; ${Number(q.answers_count || 0)} answers</span>
            </div>
            <p class="muted" style="margin:0.4rem 0;">Asked by ${esc(q.name)}</p>
            <p>${esc(q.body)}</p>
            <div class="row">
              <button type="button" class="btn btn-secondary btn-sm" data-open-question="${esc(q.id)}">View Thread</button>
              <button type="button" class="btn btn-secondary btn-sm" data-vote-q="${esc(q.id)}">Upvote</button>
            </div>
          </div>`
          )
          .join('')
      : '<div class="card empty-state">No questions posted yet.</div>';
  }

  async function openQuestionDetail(qid) {
    const data = await api(`/api/questions/${qid}`);
    const q = data.question;
    const answersHtml = (data.answers || [])
      .map(
        a => `
        <div class="comment-item">
          <div class="space-between">
            <strong>${esc(a.name)}</strong>
            <span class="badge ${a.accepted ? 'badge-success' : ''}">${a.accepted ? 'Accepted' : `${a.score} votes`}</span>
          </div>
          <p style="margin:0.35rem 0;">${esc(a.body)}</p>
          ${
            state.user && state.user.id === q.user_id && !a.accepted
              ? `<button type="button" class="btn btn-secondary btn-sm" data-accept-answer="${esc(a.id)}" data-qid="${esc(q.id)}">Accept Answer</button>`
              : ''
          }
        </div>`
      )
      .join('');

    $('question-detail-card').innerHTML = `
      <h3 style="margin-top:0;">${esc(q.title)}</h3>
      <p>${esc(q.body)}</p>
      <hr style="border:0; border-top:1px solid var(--border); margin:0.75rem 0;">
      <h4>Answers (${data.answers?.length || 0})</h4>
      ${answersHtml || '<p class="muted">No answers yet.</p>'}
      ${
        state.user
          ? `<form id="form-answer" data-qid="${esc(q.id)}" style="margin-top:0.75rem;">
              <textarea class="textarea" placeholder="Write your technical answer..." required></textarea>
              <button type="submit" class="btn btn-sm">Submit Answer</button>
            </form>`
          : ''
      }
    `;
  }

  async function loadProfile() {
    const data = await api(`/api/profile/${state.user.id}`);
    state.profile = data.profile;
    $('prof-name').value = data.user.name || '';
    $('prof-bio').value = data.profile.bio || '';
    $('prof-skills').value = (data.profile.skills || []).join(', ');
    $('prof-github').value = data.profile.github_url || '';
    $('prof-website').value = data.profile.website || '';
    $('prof-location').value = data.profile.location || '';

    const priv = await api('/api/reputation/privileges');
    $('profile-rep-box').innerHTML = `
      <div class="stat-grid" style="grid-template-columns: repeat(3, 1fr);">
        <div class="stat-box"><span class="value">${data.stats.posts}</span><span class="muted">Posts</span></div>
        <div class="stat-box"><span class="value">${data.stats.followers}</span><span class="muted">Followers</span></div>
        <div class="stat-box"><span class="value">${priv.reputation}</span><span class="muted">Reputation</span></div>
      </div>
      ${(priv.privileges || [])
        .map(
          t => `<div class="space-between" style="padding:0.45rem 0; border-bottom:1px solid var(--border);">
            <span>${esc(t.name)} (${t.min}+ rep)</span>
            <span class="badge ${t.unlocked ? 'badge-success' : ''}">${t.unlocked ? 'Unlocked' : 'Locked'}</span>
          </div>`
        )
        .join('')}
    `;
  }

  async function loadMembership() {
    const [plansRes, subRes, payRes, cfgRes] = await Promise.all([
      api('/api/plans'),
      api('/api/subscription'),
      api('/api/payments'),
      api('/api/payment/config')
    ]);
    state.plan = subRes.plan;
    $('current-plan-label').textContent = `Active Plan: ${subRes.plan?.name || 'Free'}`;
    $('razorpay-mode-badge').textContent = cfgRes.configured ? 'Razorpay Live/Test' : 'Demo Gateway';

    $('plans-grid').innerHTML = (plansRes.plans || [])
      .map(
        p => `
      <div class="card">
        <div class="space-between">
          <h3 style="margin:0;">${esc(p.name)}</h3>
          <strong>INR ${Number(p.price)}</strong>
        </div>
        <ul>${(p.features || []).map(f => `<li>${esc(f)}</li>`).join('')}</ul>
        ${
          Number(p.price) > 0 && p.id !== subRes.plan?.id
            ? `<button type="button" class="btn btn-sm" data-buy-plan="${esc(p.id)}">Upgrade to ${esc(p.name)}</button>`
            : `<span class="badge">${p.id === subRes.plan?.id ? 'Current Plan' : 'Included'}</span>`
        }
      </div>`
      )
      .join('');

    $('payments-history').innerHTML = (payRes.payments || []).length
      ? `<div class="table-wrap"><table><thead><tr><th>Invoice</th><th>Plan</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead><tbody>${payRes.payments
          .map(
            pay => `<tr><td>${esc(pay.invoice_no)}</td><td>${esc(pay.plan_name)}</td><td>INR ${Number(pay.amount)}</td><td><span class="badge badge-success">${esc(pay.status)}</span></td><td>${esc(new Date(pay.created_at).toLocaleDateString())}</td></tr>`
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted">No payments recorded yet.</p>';
  }

  async function loadSecurity() {
    const [sess, dev, act] = await Promise.all([
      api('/api/security/sessions'),
      api('/api/security/trusted-devices'),
      api('/api/security/activity')
    ]);

    $('sessions-list').innerHTML = (sess.sessions || [])
      .map(
        s => `
      <div class="space-between" style="padding:0.5rem 0; border-bottom:1px solid var(--border);">
        <div>
          <strong>${esc(s.device)} &bull; ${esc(s.browser)}</strong>
          ${s.current ? '<span class="badge badge-success">Current</span>' : ''}
          <div class="muted">${esc(s.ip)} &bull; ${esc(s.os)}</div>
        </div>
        ${
          !s.current
            ? `<button type="button" class="btn btn-danger btn-sm" data-revoke-session="${esc(s.id)}">Revoke</button>`
            : ''
        }
      </div>`
      )
      .join('');

    $('devices-list').innerHTML = (dev.devices || [])
      .map(
        d => `
      <div class="space-between" style="padding:0.5rem 0; border-bottom:1px solid var(--border);">
        <span>${esc(d.device)}</span>
        <button type="button" class="btn btn-secondary btn-sm" data-revoke-device="${esc(d.id)}">Remove</button>
      </div>`
      )
      .join('');

    $('activity-list').innerHTML = (act.activity || [])
      .map(
        a => `<div class="space-between" style="padding:0.45rem 0; border-bottom:1px solid var(--border);">
          <span>${esc(a.device)} (${esc(a.browser)} / ${esc(a.os)})</span>
          <span class="muted">${esc(a.ip)} &bull; ${esc(new Date(a.created_at).toLocaleString())}</span>
        </div>`
      )
      .join('');

    $('lang-select').value = state.user?.language || 'en';
  }

  async function loadNotifications() {
    const data = await api('/api/notifications');
    $('notifications-list').innerHTML = (data.notifications || []).length
      ? data.notifications
          .map(
            n => `
        <div class="space-between" style="padding:0.6rem 0; border-bottom:1px solid var(--border);">
          <div>
            <span class="badge">${esc(n.type)}</span>
            <span style="margin-left:0.4rem;">${esc(n.message)}</span>
            <div class="muted">${esc(new Date(n.created_at).toLocaleString())}</div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-del-notif="${esc(n.id)}">Dismiss</button>
        </div>`
          )
          .join('')
      : '<p class="muted">You are all caught up.</p>';
  }

  async function loadAdmin() {
    const [stats, reports, users, actions] = await Promise.all([
      api('/api/admin/stats'),
      api('/api/admin/reports'),
      api('/api/admin/users'),
      api('/api/admin/actions')
    ]);

    $('admin-stats-grid').innerHTML = `
      <div class="stat-box"><span class="value">${stats.users}</span><span class="muted">Users</span></div>
      <div class="stat-box"><span class="value">${stats.posts}</span><span class="muted">Published Posts</span></div>
      <div class="stat-box"><span class="value">${stats.pendingReports}</span><span class="muted">Pending Reports</span></div>
      <div class="stat-box"><span class="value">INR ${stats.revenue}</span><span class="muted">Revenue</span></div>
    `;

    $('admin-reports-list').innerHTML = reports.length
      ? reports
          .map(
            r => `
        <div class="space-between" style="padding:0.65rem 0; border-bottom:1px solid var(--border);">
          <div>
            <strong>${esc(r.reason)}</strong> <span class="badge">${esc(r.status)}</span>
            <div class="muted">Post by ${esc(r.post_owner)} &bull; Reported by ${esc(r.reporter)}</div>
          </div>
          <div class="row">
            <button type="button" class="btn btn-secondary btn-sm" data-report-status="${esc(r.id)}" data-status="resolved">Resolve</button>
            <button type="button" class="btn btn-danger btn-sm" data-admin-remove-post="${esc(r.post_id)}">Remove Post</button>
          </div>
        </div>`
          )
          .join('')
      : '<p class="muted">No reports in queue.</p>';

    $('admin-users-list').innerHTML = `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Action</th></tr></thead><tbody>${(users.users || [])
      .map(
        u => `<tr>
          <td>${esc(u.name)}</td>
          <td>${esc(u.email)}</td>
          <td>${esc(u.role)}</td>
          <td><span class="badge ${u.suspended ? 'badge-danger' : 'badge-success'}">${u.suspended ? 'Suspended' : 'Active'}</span></td>
          <td>${
            u.id !== state.user.id
              ? `<button type="button" class="btn btn-sm ${u.suspended ? 'btn-secondary' : 'btn-danger'}" data-toggle-suspend="${esc(u.id)}" data-suspended="${u.suspended ? '1' : '0'}">${u.suspended ? 'Unsuspend' : 'Suspend'}</button>`
              : '—'
          }</td>
        </tr>`
      )
      .join('')}</tbody></table></div>`;

    $('admin-actions-list').innerHTML = (actions.actions || []).length
      ? actions.actions
          .map(
            a => `<div class="space-between" style="padding:0.45rem 0; border-bottom:1px solid var(--border);">
              <span><strong>${esc(a.action)}</strong> &mdash; ${esc(a.details || a.post_id || '')}</span>
              <span class="muted">${esc(a.admin_name)} &bull; ${esc(new Date(a.created_at).toLocaleString())}</span>
            </div>`
          )
          .join('')
      : '<p class="muted">No moderation actions recorded yet.</p>';
  }

  // Event Listeners
  $('theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });

  $('btn-open-signin').addEventListener('click', () => {
    showView('auth');
    switchAuthTab('signin');
  });
  $('btn-open-register').addEventListener('click', () => {
    showView('auth');
    switchAuthTab('register');
  });
  $('hero-get-started').addEventListener('click', () => {
    showView('auth');
    switchAuthTab('register');
  });
  $('hero-browse-feed').addEventListener('click', () => {
    showView('app');
    switchTab('feed');
  });

  document.querySelectorAll('[data-auth-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchAuthTab(btn.dataset.authTab));
  });

  document.querySelectorAll('#main-nav .nav-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('modal-close').addEventListener('click', closeModal);
  $('modal-backdrop').addEventListener('click', e => {
    if (e.target === $('modal-backdrop')) closeModal();
  });

  $('form-signin').addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('si-email').value.trim();
    const password = $('si-password').value;
    const otp = $('si-otp').value.trim();
    try {
      const data = otp
        ? await api('/api/auth/login/verify', {
            method: 'POST',
            body: JSON.stringify({ email: state.pendingOtpEmail || email, password: state.pendingOtpPassword || password, otp })
          })
        : await api('/api/auth/login', {
            method: 'POST',
            body: JSON.stringify({ email, password })
          });

      if (data.requiresOtp) {
        state.pendingOtpEmail = email;
        state.pendingOtpPassword = password;
        $('si-otp-wrap').classList.remove('hidden');
        $('auth-feedback').textContent = data.demoOtp
          ? `${data.message} (Dev OTP: ${data.demoOtp})`
          : data.message;
        return;
      }

      state.user = data.user;
      state.plan = data.plan;
      updateNavForUser();
      connectNotificationsStream();
      refreshUnreadCount();
      showView('app');
      switchTab('feed');
      toast('Signed in successfully');
    } catch (err) {
      $('auth-feedback').textContent = err.message;
    }
  });

  $('form-register').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const data = await api('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: $('reg-name').value.trim(),
          email: $('reg-email').value.trim(),
          phone: $('reg-phone').value.trim(),
          password: $('reg-password').value
        })
      });
      state.user = data.user;
      state.plan = data.plan;
      updateNavForUser();
      connectNotificationsStream();
      refreshUnreadCount();
      showView('app');
      switchTab('feed');
      toast('Account created!');
    } catch (err) {
      $('auth-feedback').textContent = err.message;
    }
  });

  $('btn-request-reset').addEventListener('click', async () => {
    try {
      const data = await api('/api/auth/forgot/request', {
        method: 'POST',
        body: JSON.stringify({ email: $('fp-email').value.trim() })
      });
      $('auth-feedback').textContent = data.resetToken
        ? `${data.message} (Dev Token: ${data.resetToken})`
        : data.message;
    } catch (err) {
      $('auth-feedback').textContent = err.message;
    }
  });

  $('form-forgot').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const data = await api('/api/auth/forgot/reset', {
        method: 'POST',
        body: JSON.stringify({ token: $('fp-token').value.trim(), newPassword: $('fp-new-pw').value })
      });
      $('auth-feedback').textContent = data.message;
      toast('Password reset successfully');
    } catch (err) {
      $('auth-feedback').textContent = err.message;
    }
  });

  $('btn-logout').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    if (state.sse) state.sse.close();
    state.user = null;
    state.plan = null;
    updateNavForUser();
    showView('landing');
    toast('Signed out');
  });

  async function submitPost(isDraft) {
    const fd = new FormData();
    fd.append('title', $('post-title').value.trim());
    fd.append('content', $('post-content').value.trim());
    fd.append('code', $('post-code').value);
    fd.append('code_language', $('post-lang').value);
    fd.append('tags', $('post-tags').value.trim());
    fd.append('project_url', $('post-url').value.trim());
    fd.append('is_draft', String(isDraft));
    const file = $('post-image').files[0];
    if (file) fd.append('image', file);

    try {
      await api('/api/posts', { method: 'POST', body: fd });
      $('form-post').reset();
      toast(isDraft ? 'Draft saved' : 'Post published!');
      state.feedMode = isDraft ? 'drafts' : 'latest';
      await loadFeed(true);
    } catch (err) {
      toast(err.message);
    }
  }

  $('form-post').addEventListener('submit', e => {
    e.preventDefault();
    submitPost(false);
  });
  $('btn-save-draft').addEventListener('click', () => submitPost(true));

  $('feed-filters').addEventListener('click', e => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    state.feedMode = btn.dataset.mode;
    document.querySelectorAll('#feed-filters [data-mode]').forEach(b => {
      b.className = b === btn ? 'btn btn-sm' : 'btn btn-secondary btn-sm';
    });
    loadFeed(true);
  });

  $('active-tag-pill').addEventListener('click', () => {
    state.activeTag = '';
    loadFeed(true);
  });

  $('btn-load-more').addEventListener('click', () => {
    state.feedPage += 1;
    loadFeed(false);
  });

  // Delegated Feed & Global Actions
  document.addEventListener('click', async e => {
    const copyBtn = e.target.closest('[data-copy-code]');
    if (copyBtn) {
      const codeEl = $(`code-${copyBtn.dataset.copyCode}`);
      if (codeEl) {
        await navigator.clipboard?.writeText(codeEl.textContent);
        toast('Code copied to clipboard');
      }
      return;
    }

    const tagBtn = e.target.closest('[data-filter-tag]');
    if (tagBtn) {
      state.activeTag = tagBtn.dataset.filterTag;
      switchTab('feed');
      return;
    }

    const likeBtn = e.target.closest('[data-like-post]');
    if (likeBtn) {
      try {
        const res = await api(`/api/posts/${likeBtn.dataset.likePost}/like`, { method: 'POST' });
        likeBtn.textContent = `Like (${res.likes})`;
        likeBtn.className = `btn ${res.liked ? '' : 'btn-secondary'} btn-sm`;
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const bmBtn = e.target.closest('[data-bookmark-post]');
    if (bmBtn) {
      try {
        const res = await api(`/api/posts/${bmBtn.dataset.bookmarkPost}/bookmark`, { method: 'POST' });
        bmBtn.textContent = `Bookmark (${res.bookmarks})`;
        bmBtn.className = `btn ${res.bookmarked ? '' : 'btn-secondary'} btn-sm`;
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const shareBtn = e.target.closest('[data-share-post]');
    if (shareBtn) {
      try {
        const res = await api(`/api/posts/${shareBtn.dataset.sharePost}/share`, { method: 'POST' });
        shareBtn.textContent = `Share (${res.share_count})`;
        toast('Post share recorded');
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const cmtBtn = e.target.closest('[data-toggle-comments]');
    if (cmtBtn) {
      await loadComments(cmtBtn.dataset.toggleComments);
      return;
    }

    const delBtn = e.target.closest('[data-delete-post]');
    if (delBtn) {
      const pid = delBtn.dataset.deletePost;
      openModal(
        'Confirm Delete',
        `<p>Are you sure you want to delete this post?</p>
         <div class="row"><button type="button" class="btn btn-danger" id="confirm-del-btn">Delete Post</button></div>`
      );
      $('confirm-del-btn').onclick = async () => {
        await api(`/api/posts/${pid}`, { method: 'DELETE' });
        closeModal();
        toast('Post deleted');
        loadFeed(true);
      };
      return;
    }

    const editBtn = e.target.closest('[data-edit-post]');
    if (editBtn) {
      const post = state.posts.find(x => x.id === editBtn.dataset.editPost);
      if (!post) return;
      openModal(
        'Edit Post',
        `<form id="modal-edit-form">
          <div class="field"><label>Title</label><input id="ed-title" class="input" value="${esc(post.title || '')}"></div>
          <div class="field"><label>Content</label><textarea id="ed-content" class="textarea" required>${esc(post.content)}</textarea></div>
          <div class="field"><label>Code</label><textarea id="ed-code" class="textarea" style="font-family:monospace;">${esc(post.code || '')}</textarea></div>
          <div class="field"><label><input type="checkbox" id="ed-draft" style="width:auto;" ${post.is_draft ? 'checked' : ''}> Keep as Draft</label></div>
          <button type="submit" class="btn">Save Changes</button>
        </form>`
      );
      $('modal-edit-form').onsubmit = async ev => {
        ev.preventDefault();
        await api(`/api/posts/${post.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            title: $('ed-title').value,
            content: $('ed-content').value,
            code: $('ed-code').value,
            is_draft: $('ed-draft').checked
          })
        });
        closeModal();
        toast('Post updated');
        loadFeed(true);
      };
      return;
    }

    const repBtn = e.target.closest('[data-report-post]');
    if (repBtn) {
      const pid = repBtn.dataset.reportPost;
      openModal(
        'Report Post',
        `<form id="modal-report-form">
          <div class="field"><label>Reason</label><textarea id="rep-reason" class="textarea" required placeholder="Describe policy violation or spam..."></textarea></div>
          <button type="submit" class="btn btn-danger">Submit Report</button>
        </form>`
      );
      $('modal-report-form').onsubmit = async ev => {
        ev.preventDefault();
        await api(`/api/posts/${pid}/report`, {
          method: 'POST',
          body: JSON.stringify({ reason: $('rep-reason').value })
        });
        closeModal();
        toast('Report submitted');
      };
      return;
    }

    const openQ = e.target.closest('[data-open-question]');
    if (openQ) {
      await openQuestionDetail(openQ.dataset.openQuestion);
      return;
    }

    const voteQ = e.target.closest('[data-vote-q]');
    if (voteQ) {
      try {
        await api(`/api/targets/question/${voteQ.dataset.voteQ}/vote`, {
          method: 'POST',
          body: JSON.stringify({ value: 1 })
        });
        loadQuestions();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const acceptAns = e.target.closest('[data-accept-answer]');
    if (acceptAns) {
      await api(`/api/answers/${acceptAns.dataset.acceptAnswer}/accept`, { method: 'POST' });
      toast('Answer accepted');
      openQuestionDetail(acceptAns.dataset.qid);
      return;
    }

    const buyPlan = e.target.closest('[data-buy-plan]');
    if (buyPlan) {
      const planId = buyPlan.dataset.buyPlan;
      try {
        const orderRes = await api('/api/subscription/checkout', {
          method: 'POST',
          body: JSON.stringify({ planId })
        });
        if (orderRes.demoMode) {
          const ver = await api('/api/payment/verify', {
            method: 'POST',
            body: JSON.stringify({ planId, demoMode: true })
          });
          toast(ver.message);
          return;
        }
        if (typeof Razorpay === 'undefined') {
          toast('Razorpay Checkout SDK unavailable');
          return;
        }
        const rzp = new Razorpay({
          key: orderRes.keyId,
          amount: orderRes.amount,
          currency: orderRes.currency,
          order_id: orderRes.orderId,
          name: 'DevCommunity',
          description: `${orderRes.plan.name} Membership`,
          handler: async resp => {
            await api('/api/subscription/razorpay/verify', {
              method: 'POST',
              body: JSON.stringify({ ...resp, planId })
            });
            toast('Subscription activated!');
            loadMembership();
          }
        });
        rzp.open();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const revSess = e.target.closest('[data-revoke-session]');
    if (revSess) {
      await api(`/api/security/sessions/${revSess.dataset.revokeSession}`, { method: 'DELETE' });
      toast('Session revoked');
      loadSecurity();
      return;
    }

    const revDev = e.target.closest('[data-revoke-device]');
    if (revDev) {
      await api(`/api/auth/trusted-devices/${revDev.dataset.revokeDevice}/revoke`, { method: 'POST' });
      toast('Trusted device removed');
      loadSecurity();
      return;
    }

    const delNotif = e.target.closest('[data-del-notif]');
    if (delNotif) {
      await api(`/api/notifications/${delNotif.dataset.delNotif}`, { method: 'DELETE' });
      loadNotifications();
      refreshUnreadCount();
      return;
    }

    const repStatus = e.target.closest('[data-report-status]');
    if (repStatus) {
      await api(`/api/admin/reports/${repStatus.dataset.reportStatus}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: repStatus.dataset.status })
      });
      toast('Report updated');
      loadAdmin();
      return;
    }

    const adminRem = e.target.closest('[data-admin-remove-post]');
    if (adminRem) {
      await api(`/api/admin/posts/${adminRem.dataset.adminRemovePost}/remove`, { method: 'POST' });
      toast('Post removed');
      loadAdmin();
      return;
    }

    const suspBtn = e.target.closest('[data-toggle-suspend]');
    if (suspBtn) {
      const uid = suspBtn.dataset.toggleSuspend;
      const isSusp = suspBtn.dataset.suspended === '1';
      await api(`/api/admin/users/${uid}/${isSusp ? 'unsuspend' : 'suspend'}`, { method: 'POST' });
      toast(isSusp ? 'User unsuspended' : 'User suspended');
      loadAdmin();
    }
  });

  document.addEventListener('submit', async e => {
    const cmtForm = e.target.closest('[data-comment-form]');
    if (cmtForm) {
      e.preventDefault();
      const postId = cmtForm.dataset.commentForm;
      const input = cmtForm.querySelector('input');
      await api(`/api/posts/${postId}/comment`, {
        method: 'POST',
        body: JSON.stringify({ content: input.value.trim() })
      });
      loadComments(postId);
      return;
    }

    if (e.target.id === 'form-answer') {
      e.preventDefault();
      const qid = e.target.dataset.qid;
      const body = e.target.querySelector('textarea').value.trim();
      await api('/api/answers', { method: 'POST', body: JSON.stringify({ questionId: qid, body }) });
      toast('Answer posted');
      openQuestionDetail(qid);
    }
  });

  $('form-question').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/questions', {
        method: 'POST',
        body: JSON.stringify({ title: $('q-title').value.trim(), body: $('q-body').value.trim() })
      });
      $('form-question').reset();
      toast('Question posted');
      loadQuestions();
    } catch (err) {
      toast(err.message);
    }
  });

  $('form-search').addEventListener('submit', async e => {
    e.preventDefault();
    const params = new URLSearchParams({
      q: $('search-q').value.trim(),
      skill: $('search-skill').value.trim()
    });
    const data = await api(`/api/search?${params.toString()}`);
    $('search-results').innerHTML = `
      <div class="card">
        <h3 style="margin-top:0;">Developers (${data.users?.length || 0})</h3>
        ${(data.users || [])
          .map(u => `<div style="padding:0.45rem 0; border-bottom:1px solid var(--border);"><strong>${esc(u.name)}</strong> (${u.reputation} rep) &mdash; <span class="muted">${esc(u.skills || '[]')}</span></div>`)
          .join('') || '<p class="muted">No matching developers.</p>'}
      </div>
      <div class="card">
        <h3 style="margin-top:0;">Posts (${data.posts?.length || 0})</h3>
        ${(data.posts || []).map(p => `<div style="padding:0.45rem 0; border-bottom:1px solid var(--border);"><strong>${esc(p.name)}:</strong> ${esc(p.title || p.content.slice(0, 120))}</div>`).join('') || '<p class="muted">No matching posts.</p>'}
      </div>
    `;
  });

  $('form-profile').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const res = await api('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({
          name: $('prof-name').value.trim(),
          bio: $('prof-bio').value.trim(),
          skills: $('prof-skills').value.trim(),
          github_url: $('prof-github').value.trim(),
          website: $('prof-website').value.trim(),
          location: $('prof-location').value.trim()
        })
      });
      state.user = res.user;
      updateNavForUser();
      toast('Profile saved');
    } catch (err) {
      toast(err.message);
    }
  });

  $('form-change-pw').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: $('cp-cur').value, newPassword: $('cp-new').value })
      });
      $('form-change-pw').reset();
      toast('Password updated');
    } catch (err) {
      toast(err.message);
    }
  });

  $('btn-lang-otp').addEventListener('click', async () => {
    try {
      const res = await api('/api/language/request', {
        method: 'POST',
        body: JSON.stringify({ language: $('lang-select').value })
      });
      $('lang-verify-row').classList.remove('hidden');
      toast(res.demoOtp ? `OTP: ${res.demoOtp}` : res.message);
    } catch (err) {
      toast(err.message);
    }
  });

  $('btn-lang-verify').addEventListener('click', async () => {
    try {
      const res = await api('/api/language/verify', {
        method: 'POST',
        body: JSON.stringify({ language: $('lang-select').value, otp: $('lang-otp-input').value.trim() })
      });
      state.user = res.user;
      $('lang-verify-row').classList.add('hidden');
      toast('Language updated');
    } catch (err) {
      toast(err.message);
    }
  });

  $('btn-mark-all-read').addEventListener('click', async () => {
    await api('/api/notifications/read', { method: 'POST' });
    loadNotifications();
    refreshUnreadCount();
  });

  $('btn-cleanup-dups').addEventListener('click', async () => {
    const res = await api('/api/admin/cleanup-duplicates', { method: 'POST' });
    toast(`Removed ${res.removed} duplicate posts`);
    loadAdmin();
  });

  // Boot
  applyTheme(localStorage.getItem('dc_theme') || 'light');
  api('/api/auth/me')
    .then(data => {
      state.user = data.user;
      state.plan = data.plan;
      updateNavForUser();
      connectNotificationsStream();
      refreshUnreadCount();
      showView('app');
      switchTab('feed');
    })
    .catch(() => {
      updateNavForUser();
      showView('landing');
    });
})();
