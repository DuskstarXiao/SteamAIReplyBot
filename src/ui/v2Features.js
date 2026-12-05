// ==========================================================================
// Steam AI Reply Bot V2.1 - QR Auth, Friends Wall Nickname Inference,
// Task Actions, Phrases/Users, Settings Tabs & SSE Live Logs
// ==========================================================================
(function (global) {
  'use strict';

  let qrPollTimer = null;
  let currentRulesUsersSubtab = 'users';
  let currentUsersFilter = 'all';
  let cachedUsersList = [];
  let logEventSource = null;

  function esc(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function safeUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url, window.location.origin);
      if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString();
    } catch {}
    return '';
  }

  function toast(msg, type) {
    if (typeof global.showToast === 'function') {
      global.showToast(msg, type || 'info');
    }
  }

  function fmtDate(iso) {
    if (!iso) return '-';
    if (typeof global.formatTime === 'function') return global.formatTime(iso);
    try {
      const d = new Date(iso);
      return isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
    } catch {
      return String(iso);
    }
  }

  // ------------------------------------------------------------------------
  // 0. Shell Ergonomics: Settings Tabs, Clickable Header Pills, Mobile Drawer & ESC
  // ------------------------------------------------------------------------
  function setupShellEnhancements() {
    // Settings Category Tabs
    const settingsTabs = document.querySelectorAll('#settings-tab-pills .seg-tab');
    settingsTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.getAttribute('data-stab') || 'network';
        settingsTabs.forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        document.querySelectorAll('.settings-tab-pane').forEach((pane) => {
          pane.classList.toggle('active', pane.id === `settings-pane-${target}`);
        });
      });
    });

    // Clickable top header pills -> direct navigation
    document.getElementById('global-session-pill')?.addEventListener('click', () => {
      if (typeof global.switchView === 'function') global.switchView('session');
    });
    document.getElementById('global-engine-pill')?.addEventListener('click', () => {
      if (typeof global.switchView === 'function') global.switchView('session');
    });

    // Mobile Sidebar Drawer
    const sidebar = document.getElementById('app-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    const btnMenu = document.getElementById('btn-mobile-menu');
    const closeDrawer = () => {
      sidebar?.classList.remove('mobile-open');
      backdrop?.classList.remove('active');
    };
    btnMenu?.addEventListener('click', () => {
      sidebar?.classList.toggle('mobile-open');
      backdrop?.classList.toggle('active');
    });
    backdrop?.addEventListener('click', closeDrawer);
    document.querySelectorAll('.nav-item[data-view]').forEach((item) => {
      item.addEventListener('click', closeDrawer);
    });

    // ESC closes any active modal
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-overlay.active').forEach((m) => m.classList.remove('active'));
      }
    });

    // Nickname Modal setup
    setupNicknameModal();
  }

  // ------------------------------------------------------------------------
  // 1. Transport Engine Indicator & QR Code Login Controller
  // ------------------------------------------------------------------------
  function renderEngineBadge(transportEngine, httpAuth) {
    const headerPill = document.getElementById('global-engine-pill');
    const headerText = document.getElementById('header-engine-text');
    const qrBadge = document.getElementById('qr-engine-badge');
    const qrModeEl = document.getElementById('qr-transport-mode');
    const refreshExpEl = document.getElementById('qr-refresh-token-exp');
    const webExpEl = document.getElementById('qr-web-cookie-exp');

    const isHttp = transportEngine === 'http';
    if (headerPill && headerText) {
      headerPill.className = 'status-indicator-pill clickable-pill ' + (isHttp ? 'engine-pill-http' : 'engine-pill-browser');
      headerText.textContent = isHttp ? '⚡ 纯 HTTP 轻引擎' : '🌐 浏览器模式';
    }
    if (qrBadge) {
      qrBadge.className = 'badge ' + (isHttp ? 'badge-success' : 'badge-info');
      qrBadge.textContent = isHttp ? '纯 HTTP 轻引擎 (零浏览器)' : '浏览器兼容模式';
    }
    if (qrModeEl) {
      qrModeEl.textContent = isHttp
        ? '⚡ 纯 Node HTTP 轻引擎（已启用自动续期，无需常驻 Chromium）'
        : '🌐 Playwright 浏览器模式（扫码后自动切换为纯 HTTP 轻引擎）';
    }
    if (httpAuth) {
      if (refreshExpEl) {
        if (httpAuth.hasSession && httpAuth.hasRefreshToken) {
          refreshExpEl.textContent = httpAuth.refreshTokenExpiresAt
            ? `有效至 ${fmtDate(httpAuth.refreshTokenExpiresAt)} (${httpAuth.accountName || httpAuth.steamId64})`
            : `已保存加密长期令牌 (${httpAuth.accountName || httpAuth.steamId64})`;
        } else if (httpAuth.hasSession) {
          refreshExpEl.textContent = `已保存 Web Cookie (${httpAuth.steamId64})`;
        } else {
          refreshExpEl.textContent = '未绑定（扫码后自动生成 ~200 天加密令牌）';
        }
      }
      if (webExpEl) {
        webExpEl.textContent = httpAuth.webCookieExpiresAt
          ? `${fmtDate(httpAuth.webCookieExpiresAt)}（到期前自动无感续期）`
          : (httpAuth.hasSession ? '活跃中' : '-');
      }
    }
  }

  function renderQrSnapshot(qr) {
    const frame = document.getElementById('qr-image-frame');
    const img = document.getElementById('qr-code-img');
    const placeholder = document.getElementById('qr-placeholder-text');
    const banner = document.getElementById('qr-status-banner');
    const btnStart = document.getElementById('btn-qr-start');
    const btnCancel = document.getElementById('btn-qr-cancel');

    if (!qr) return;

    if (banner) {
      banner.className = 'qr-status-banner';
      if (qr.state === 'scanned_confirm_on_phone') banner.classList.add('state-scanned');
      if (qr.state === 'authenticated') banner.classList.add('state-authenticated');
      if (qr.state === 'error' || qr.state === 'expired') banner.classList.add('state-error');
      if (qr.message) banner.textContent = qr.message;
    }

    if (qr.qrDataUrl && (qr.state === 'waiting_scan' || qr.state === 'scanned_confirm_on_phone')) {
      if (img) {
        img.src = qr.qrDataUrl;
        img.style.display = 'block';
      }
      if (placeholder) placeholder.style.display = 'none';
      if (frame) frame.classList.add('has-qr');
      if (btnCancel) btnCancel.style.display = 'inline-flex';
      if (btnStart) btnStart.textContent = '🔄 刷新二维码';
    } else {
      if (img) {
        img.removeAttribute('src');
        img.style.display = 'none';
      }
      if (placeholder) {
        placeholder.style.display = 'block';
        placeholder.textContent =
          qr.state === 'authenticated'
            ? '✅ 扫码登录成功！'
            : qr.state === 'starting'
              ? '⏳ 正在生成二维码...'
              : '点击右侧「生成登录二维码」用 Steam App 扫码';
      }
      if (frame) frame.classList.remove('has-qr');
      if (btnCancel) btnCancel.style.display = 'none';
      if (btnStart) btnStart.textContent = '📱 生成登录二维码';
    }
  }

  function stopQrPolling() {
    if (qrPollTimer) {
      clearTimeout(qrPollTimer);
      qrPollTimer = null;
    }
  }

  async function fetchQrAuthStatus(continuePolling) {
    try {
      const res = await fetch('/api/auth/qr/status');
      if (!res.ok) return null;
      const data = await res.json();
      if (data.success) {
        renderEngineBadge(data.transportEngine, data.httpAuth);
        if (data.qr) {
          renderQrSnapshot(data.qr);
          if (data.qr.state === 'authenticated') {
            stopQrPolling();
            toast('✅ Steam 扫码登录成功！已启用纯 HTTP 轻引擎', 'success');
            if (typeof global.fetchStatus === 'function') global.fetchStatus();
            if (typeof global.fetchSession === 'function') global.fetchSession(true);
            return data;
          }
          if (data.qr.state === 'expired' || data.qr.state === 'error' || data.qr.state === 'idle') {
            stopQrPolling();
            return data;
          }
          if (continuePolling && (data.qr.state === 'waiting_scan' || data.qr.state === 'scanned_confirm_on_phone' || data.qr.state === 'starting')) {
            stopQrPolling();
            qrPollTimer = setTimeout(() => fetchQrAuthStatus(true), 1500);
          }
        }
      }
      return data;
    } catch {
      return null;
    }
  }

  async function startQrLogin() {
    stopQrPolling();
    const btnStart = document.getElementById('btn-qr-start');
    const btnStartTop = document.getElementById('btn-qr-start-top');
    if (btnStart) btnStart.disabled = true;
    if (btnStartTop) btnStartTop.disabled = true;
    renderQrSnapshot({ state: 'starting', message: '正在向 Steam 请求登录二维码（自动走已开启的 Clash/代理通道）...' });

    try {
      const res = await fetch('/api/auth/qr/start', { method: 'POST' });
      const data = await res.json();
      if (data.qr) {
        renderQrSnapshot(data.qr);
      }
      if (data.success) {
        toast('📱 二维码已生成！请打开手机 Steam App 扫码确认', 'info');
        qrPollTimer = setTimeout(() => fetchQrAuthStatus(true), 1500);
      } else {
        toast(data.qr?.message || data.error || '生成二维码失败', 'danger');
      }
    } catch (err) {
      toast('发起扫码登录失败: ' + err.message, 'danger');
    } finally {
      if (btnStart) btnStart.disabled = false;
      if (btnStartTop) btnStartTop.disabled = false;
    }
  }

  function setupQrAuthHandlers() {
    document.getElementById('btn-qr-start')?.addEventListener('click', startQrLogin);
    document.getElementById('btn-qr-start-top')?.addEventListener('click', startQrLogin);

    document.getElementById('btn-qr-cancel')?.addEventListener('click', async () => {
      stopQrPolling();
      try {
        await fetch('/api/auth/qr/cancel', { method: 'POST' });
      } catch {}
      renderQrSnapshot({ state: 'idle', message: '已取消扫码登录' });
    });

    document.getElementById('btn-auth-refresh')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-auth-refresh');
      if (btn) btn.disabled = true;
      toast('正在使用长期加密令牌续期 Web Cookie...', 'info');
      try {
        const res = await fetch('/api/auth/refresh', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '会话 Cookie 续期成功', 'success');
          if (data.httpAuth) renderEngineBadge('http', data.httpAuth);
          if (data.health && typeof global.renderSessionUI === 'function') global.renderSessionUI(data.health);
          if (typeof global.fetchStatus === 'function') global.fetchStatus();
        } else {
          toast(data.error || '续期失败', 'danger');
        }
      } catch (err) {
        toast('续期请求失败: ' + err.message, 'danger');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById('btn-auth-logout')?.addEventListener('click', async () => {
      if (!confirm('确定清除本地加密保存的 Steam 令牌吗？清除后需要重新扫码登录。')) return;
      stopQrPolling();
      try {
        const res = await fetch('/api/auth/logout', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          toast('已清除本地加密凭证', 'info');
          await fetchQrAuthStatus(false);
          if (typeof global.fetchStatus === 'function') global.fetchStatus();
          if (typeof global.fetchSession === 'function') global.fetchSession(true);
        }
      } catch (err) {
        toast('退出失败: ' + err.message, 'danger');
      }
    });
  }

  // ------------------------------------------------------------------------
  // 2. Friend Nickname Edit Modal & Wall Inference Actions
  // ------------------------------------------------------------------------
  function openNicknameModal(userObj) {
    const modal = document.getElementById('nickname-modal');
    if (!modal || !userObj) return;
    document.getElementById('nick-form-steamid').value = userObj.steam_id || '';
    document.getElementById('nick-form-displayname').value = userObj.display_name || '';
    document.getElementById('nick-form-display-preview').textContent = userObj.display_name || userObj.steam_id || '-';
    document.getElementById('nick-form-input').value =
      userObj.effective_nickname || userObj.inferred_name || '';
    document.getElementById('nickname-modal-title').textContent =
      `设置好友称呼 · ${userObj.display_name || userObj.steam_id}`;

    const evBox = document.getElementById('nick-form-evidence-box');
    const ev = userObj.inferred_evidence_obj;
    if (evBox) {
      if (userObj.inferred_name || (ev && Array.isArray(ev.samples) && ev.samples.length > 0)) {
        const samplesHtml = (ev?.samples || [])
          .slice(0, 4)
          .map((s) => `<div class="wall-evidence-item"><span class="wall-evidence-author">${esc(s.author)}:</span>“${esc(s.content)}”</div>`)
          .join('');
        evBox.style.display = 'block';
        evBox.innerHTML = `
          <div class="wall-infer-reason mb-2">
            <b>主页拟定参考：</b>${userObj.inferred_name ? `建议「${esc(userObj.inferred_name)}」(${Math.round((userObj.inferred_confidence || 0) * 100)}%) · ` : ''}${esc(ev?.reason || '')}
          </div>
          ${samplesHtml ? `<div class="wall-evidence-list">${samplesHtml}</div>` : ''}
        `;
      } else {
        evBox.style.display = 'none';
        evBox.innerHTML = '';
      }
    }

    modal.classList.add('active');
    setTimeout(() => document.getElementById('nick-form-input')?.focus(), 80);
  }

  function closeNicknameModal() {
    document.getElementById('nickname-modal')?.classList.remove('active');
  }

  function setupNicknameModal() {
    const modal = document.getElementById('nickname-modal');
    document.getElementById('nickname-modal-close-btn')?.addEventListener('click', closeNicknameModal);
    document.getElementById('nickname-modal-cancel-btn')?.addEventListener('click', closeNicknameModal);
    modal?.addEventListener('click', (e) => {
      if (e.target === modal) closeNicknameModal();
    });

    document.getElementById('nickname-edit-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const steamId = document.getElementById('nick-form-steamid')?.value?.trim();
      const displayName = document.getElementById('nick-form-displayname')?.value?.trim();
      const nickname = document.getElementById('nick-form-input')?.value?.trim();
      if (!steamId || !nickname) {
        toast('请输入有效的称呼内容', 'warning');
        return;
      }
      try {
        const res = await fetch('/api/users/nickname/set', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ steamId, displayName, nickname, mode: 'manual' })
        });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '称呼已保存', 'success');
          closeNicknameModal();
          fetchUsers();
        } else {
          toast(data.error || '保存失败', 'danger');
        }
      } catch (err) {
        toast('请求失败: ' + err.message, 'danger');
      }
    });

    document.getElementById('btn-nick-clear')?.addEventListener('click', async () => {
      const steamId = document.getElementById('nick-form-steamid')?.value?.trim();
      if (!steamId) return;
      try {
        const res = await fetch('/api/users/nickname/set', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ steamId, mode: 'clear' })
        });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '已恢复自动识别', 'info');
          closeNicknameModal();
          fetchUsers();
        } else {
          toast(data.error || '操作失败', 'danger');
        }
      } catch (err) {
        toast('请求失败: ' + err.message, 'danger');
      }
    });
  }

  async function triggerSingleUserWallInfer(opts, triggerBtn) {
    if (!opts || !opts.steamId) return null;
    const origText = triggerBtn ? triggerBtn.textContent : '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = '⏳ 扫描中...';
    }
    try {
      const res = await fetch('/api/users/nickname/infer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          steamId: opts.steamId,
          profileUrl: opts.profileUrl || '',
          displayName: opts.displayName || ''
        })
      });
      const data = await res.json();
      if (data.success) {
        toast(data.message || '主页称呼扫描完成', data.result?.found ? 'success' : 'info');
        fetchUsers();
        return data.result;
      } else {
        toast(data.error || '扫描失败', 'danger');
        return null;
      }
    } catch (err) {
      toast('扫描请求失败: ' + err.message, 'danger');
      return null;
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origText;
      }
    }
  }

  // ------------------------------------------------------------------------
  // 3. Operational Task Controls inside Task Detail Modal
  // ------------------------------------------------------------------------
  function bindTaskModalActions(container, task, onUpdated) {
    if (!container || !task || task.is_comment_only) return;
    const status = String(task.task_status || '').toLowerCase();
    const canEdit = status !== 'replied' && status !== 'sending';
    const canRetry = status !== 'replied' && status !== 'sending';
    const canCancel = status !== 'replied' && status !== 'cancelled';

    const wrap = document.createElement('div');
    wrap.className = 'mt-3';

    if (canEdit) {
      const editLabel = document.createElement('label');
      editLabel.className = 'detail-label';
      editLabel.innerHTML = '<b>✏️ 修改拟回复内容 (发送前可编辑):</b>';
      const textarea = document.createElement('textarea');
      textarea.className = 'task-edit-box';
      textarea.rows = 3;
      textarea.value = task.reply_text || '';

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn btn-primary btn-sm mt-2';
      saveBtn.textContent = '💾 保存修改后的回复文本';
      saveBtn.addEventListener('click', async () => {
        const nextText = textarea.value.trim();
        if (!nextText) {
          toast('回复内容不能为空', 'warning');
          return;
        }
        saveBtn.disabled = true;
        try {
          const res = await fetch(`/api/tasks/${encodeURIComponent(task.task_id)}/edit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ replyText: nextText })
          });
          const data = await res.json();
          if (data.success) {
            toast('回复内容已更新', 'success');
            task.reply_text = nextText;
            if (typeof onUpdated === 'function') onUpdated();
          } else {
            toast(data.error || '更新失败', 'danger');
          }
        } catch (err) {
          toast('请求失败: ' + err.message, 'danger');
        } finally {
          saveBtn.disabled = false;
        }
      });

      wrap.appendChild(editLabel);
      wrap.appendChild(textarea);
      wrap.appendChild(saveBtn);
    }

    const actions = document.createElement('div');
    actions.className = 'task-modal-actions';

    const runTaskPost = async (actionPath, confirmMsg) => {
      if (confirmMsg && !confirm(confirmMsg)) return;
      try {
        const res = await fetch(`/api/tasks/${encodeURIComponent(task.task_id)}/${actionPath}`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '操作成功', 'success');
          document.getElementById('task-modal')?.classList.remove('active');
          if (typeof onUpdated === 'function') onUpdated();
        } else {
          toast(data.error || '操作失败', 'danger');
        }
      } catch (err) {
        toast('请求失败: ' + err.message, 'danger');
      }
    };

    if (canRetry) {
      const btnRetry = document.createElement('button');
      btnRetry.type = 'button';
      btnRetry.className = 'btn btn-primary btn-sm';
      btnRetry.textContent = '🔄 立即重试';
      btnRetry.addEventListener('click', () => runTaskPost('retry'));
      actions.appendChild(btnRetry);
    }

    if (status !== 'replied') {
      const btnMark = document.createElement('button');
      btnMark.type = 'button';
      btnMark.className = 'btn btn-success btn-sm';
      btnMark.textContent = '✅ 标记已回';
      btnMark.addEventListener('click', () => runTaskPost('mark-replied', '确认手动将该任务标记为已回复（不再发送）？'));
      actions.appendChild(btnMark);
    }

    if (canCancel) {
      const btnCancel = document.createElement('button');
      btnCancel.type = 'button';
      btnCancel.className = 'btn btn-secondary btn-sm';
      btnCancel.textContent = '⏭️ 跳过取消';
      btnCancel.addEventListener('click', () => runTaskPost('cancel', '确认跳过并取消此回复任务？'));
      actions.appendChild(btnCancel);
    }

    if (task.target_steam_id) {
      const btnInfer = document.createElement('button');
      btnInfer.type = 'button';
      btnInfer.className = 'btn btn-outline btn-sm';
      btnInfer.textContent = '✨ 扫主页拟称呼';
      btnInfer.addEventListener('click', () => {
        triggerSingleUserWallInfer(
          {
            steamId: task.target_steam_id,
            profileUrl: task.target_profile_url,
            displayName: task.commenter_name
          },
          btnInfer
        );
      });
      actions.appendChild(btnInfer);

      const btnNick = document.createElement('button');
      btnNick.type = 'button';
      btnNick.className = 'btn btn-outline-info btn-sm';
      btnNick.textContent = '✏️ 备注称呼';
      btnNick.addEventListener('click', () => {
        openNicknameModal({
          steam_id: task.target_steam_id,
          display_name: task.commenter_name || task.target_steam_id
        });
      });
      actions.appendChild(btnNick);

      const btnBlock = document.createElement('button');
      btnBlock.type = 'button';
      btnBlock.className = 'btn btn-outline-danger btn-sm';
      btnBlock.textContent = '🚫 拉黑';
      btnBlock.addEventListener('click', async () => {
        if (!confirm(`确认将访客 ${task.commenter_name || task.target_steam_id} 加入黑名单？后续留言将自动静默跳过。`)) return;
        try {
          const res = await fetch('/api/users/blacklist', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              steamId: task.target_steam_id,
              blacklisted: true,
              profileUrl: task.target_profile_url,
              displayName: task.commenter_name
            })
          });
          const data = await res.json();
          if (data.success) {
            toast(data.message || '已拉黑该访客', 'warning');
          } else {
            toast(data.error || '拉黑失败', 'danger');
          }
        } catch (err) {
          toast('请求失败: ' + err.message, 'danger');
        }
      });
      actions.appendChild(btnBlock);
    }

    wrap.appendChild(actions);
    container.appendChild(wrap);
  }

  // ------------------------------------------------------------------------
  // 4. AI Learned Phrases & Friends Wall Nickname / Blacklist / Favorites View
  // ------------------------------------------------------------------------
  async function fetchPhrases() {
    const tbody = document.getElementById('phrases-table-body');
    if (!tbody) return;
    try {
      const res = await fetch('/api/phrases');
      const data = await res.json();
      if (!data.success) return;
      const list = Array.isArray(data.phrases) ? data.phrases : [];
      if (list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center py-4 text-muted">暂无已记录短语，运行一段时间后 AI 会自动沉淀高频留言规则</td></tr>';
        return;
      }
      tbody.innerHTML = list
        .map((p) => {
          const isStable = p.status === 'stable';
          const norm = esc(p.normalized || p.phrase);
          return `
            <tr>
              <td><b>${esc(p.phrase)}</b></td>
              <td><span class="badge badge-info">${esc(p.category)}</span> <span class="badge badge-secondary">${esc(p.language)}</span></td>
              <td>${Number(p.hitCount || 0)} 次 (${Math.round((p.confidence || 0) * 100)}%)</td>
              <td><span class="badge ${isStable ? 'badge-success' : 'badge-warning'}">${isStable ? '已生效' : '候选中'}</span></td>
              <td><small class="text-muted">${esc(p.source || 'manual')}</small></td>
              <td>
                <div class="row-action-group">
                  <button type="button" class="btn btn-xs btn-secondary btn-phrase-toggle" data-phrase="${norm}" data-next="${isStable ? 'candidate' : 'stable'}">${isStable ? '降为候选' : '立即生效'}</button>
                  <button type="button" class="btn btn-xs btn-outline-danger btn-phrase-delete" data-phrase="${norm}">删除</button>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-center py-4 text-danger">加载失败: ${esc(err.message)}</td></tr>`;
    }
  }

  function renderUsersTable() {
    const tbody = document.getElementById('users-table-body');
    if (!tbody) return;
    const kw = (document.getElementById('user-search-input')?.value || '').trim().toLowerCase();

    const filtered = cachedUsersList.filter((u) => {
      if (!kw) return true;
      const hay = [
        u.display_name,
        u.steam_id,
        u.effective_nickname,
        u.inferred_name,
        u.preferred_name
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(kw);
    });

    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">当前筛选条件下暂无好友记录</td></tr>';
      return;
    }

    tbody.innerHTML = filtered
      .map((u) => {
        const isBl = Number(u.blacklisted) === 1;
        const isFav = Number(u.favorite) === 1;
        const isFreq = (Number(u.interaction_count || 0) >= 3 || Number(u.replied_count || 0) >= 2) && !isBl;
        const sid = esc(u.steam_id);
        const dispName = u.display_name || u.steam_id || 'Steam用户';
        const initials = Array.from(String(dispName).replace(/^[\s\[\]【】()（）★☆✦✧✿❀🐾·•\-_]+/, ''))[0] || 'S';
        const href = safeUrl(u.profile_url);
        const nameHtml = href
          ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" class="profile-link"><b>${esc(dispName)}</b></a>`
          : `<b>${esc(dispName)}</b>`;

        // Effective nickname pill
        let nickPillHtml = '<span class="nickname-pill src-none">未设定（默认昵称）</span>';
        if (u.effective_nickname) {
          const src = u.effective_nickname_source;
          if (src === 'manual') {
            nickPillHtml = `<span class="nickname-pill src-manual" title="手动备注（最高优先级）">✏️ ${esc(u.effective_nickname)}</span>`;
          } else if (src === 'wall_inferred') {
            nickPillHtml = `<span class="nickname-pill src-wall" title="来自对方主页留言拟定并已生效">✨ ${esc(u.effective_nickname)}</span>`;
          } else {
            nickPillHtml = `<span class="nickname-pill src-local" title="本地规则从 Steam 昵称提取">🤖 ${esc(u.effective_nickname)}</span>`;
          }
        }

        // Wall inference status + evidence snippets
        const ev = u.inferred_evidence_obj;
        let inferHtml = '<span class="text-xs text-muted">尚未扫描对方主页留言</span>';
        if (u.inferred_name) {
          const confPct = Math.round((Number(u.inferred_confidence || 0)) * 100);
          const st = u.inferred_status || 'suggested';
          const statusBadge =
            st === 'accepted'
              ? '<span class="badge badge-success">✅ 已生效</span>'
              : st === 'rejected'
                ? '<span class="badge badge-secondary">已忽略</span>'
                : '<span class="badge badge-warning">💡 待确认</span>';
          const samples = Array.isArray(ev?.samples) ? ev.samples.slice(0, 2) : [];
          const samplesHtml = samples.length
            ? `<div class="wall-evidence-list">${samples
                .map(
                  (s) =>
                    `<div class="wall-evidence-item"><span class="wall-evidence-author">${esc(s.author)}:</span>“${esc(s.content)}”</div>`
                )
                .join('')}</div>`
            : '';
          const approveBtns =
            st !== 'accepted'
              ? `<div class="wall-infer-actions">
                   <button type="button" class="btn btn-xs btn-success btn-nick-accept" data-sid="${sid}">✓ 采纳「${esc(u.inferred_name)}」</button>
                   ${st !== 'rejected' ? `<button type="button" class="btn btn-xs btn-secondary btn-nick-reject" data-sid="${sid}">✕ 忽略</button>` : ''}
                 </div>`
              : '';
          inferHtml = `
            <div class="wall-infer-box">
              <div class="wall-infer-header">
                <b class="text-accent">「${esc(u.inferred_name)}」</b>
                <span class="badge badge-info">${confPct}%</span>
                ${statusBadge}
              </div>
              ${ev?.reason ? `<div class="wall-infer-reason">${esc(ev.reason)}</div>` : ''}
              ${samplesHtml}
              ${approveBtns}
            </div>
          `;
        } else if (u.inferred_at) {
          inferHtml = `
            <div class="wall-infer-box">
              <div class="wall-infer-reason">已扫描 (${esc(fmtDate(u.inferred_at))})</div>
              <div class="wall-infer-reason">${esc(ev?.reason || '暂未发现一致称呼')}</div>
            </div>
          `;
        }

        const tags = [];
        if (isBl) tags.push('<span class="badge badge-danger">🚫 黑名单</span>');
        if (isFav) tags.push('<span class="badge badge-warning">⭐ 星标</span>');
        if (isFreq) tags.push('<span class="badge badge-info">💬 常互评</span>');
        if (tags.length === 0) tags.push('<span class="badge badge-secondary">访客</span>');

        return `
          <tr>
            <td>
              <div class="friend-cell">
                <div class="friend-avatar ${isBl ? 'is-bl' : isFav ? 'is-fav' : ''}">${esc(initials.toUpperCase())}</div>
                <div class="friend-meta">
                  <div>${nameHtml}</div>
                  <div class="friend-stats-line">互动 ${Number(u.interaction_count || 0)} · 回复 ${Number(u.replied_count || 0)}${Number(u.spam_count || 0) > 0 ? ` · 垃圾 ${Number(u.spam_count)}` : ''}</div>
                  <small class="text-muted font-mono" style="font-size: 11px;">${sid}</small>
                </div>
              </div>
            </td>
            <td>${nickPillHtml}</td>
            <td>${inferHtml}</td>
            <td><div style="display:flex;flex-wrap:wrap;gap:4px;">${tags.join('')}</div></td>
            <td>
              <div class="row-action-group">
                <button type="button" class="btn btn-xs btn-outline btn-user-infer" data-sid="${sid}" title="抓取对方 Steam 主页他人留言，自动拟定称呼">🔍 扫主页</button>
                <button type="button" class="btn btn-xs btn-outline-info btn-user-nick-edit" data-sid="${sid}" title="手动设置或修改称呼">✏️ 称呼</button>
                <button type="button" class="btn btn-xs ${isFav ? 'btn-warning' : 'btn-secondary'} btn-user-fav" data-sid="${sid}" data-next="${isFav ? '0' : '1'}" title="${isFav ? '取消星标' : '设为星标常客'}">${isFav ? '★' : '☆'}</button>
                <button type="button" class="btn btn-xs ${isBl ? 'btn-secondary' : 'btn-outline-danger'} btn-user-bl" data-sid="${sid}" data-next="${isBl ? '0' : '1'}">${isBl ? '解封' : '拉黑'}</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  async function fetchUsers() {
    const tbody = document.getElementById('users-table-body');
    if (!tbody) return;
    try {
      const res = await fetch(`/api/users?filter=${encodeURIComponent(currentUsersFilter)}&limit=120`);
      const data = await res.json();
      if (!data.success) return;
      cachedUsersList = Array.isArray(data.users) ? data.users : [];

      const nickBadge = document.getElementById('sidebar-nickname-badge');
      if (nickBadge) {
        const cnt = Number(data.pendingSuggestionsCount || 0);
        if (cnt > 0) {
          nickBadge.textContent = String(cnt);
          nickBadge.style.display = 'inline-block';
        } else {
          nickBadge.style.display = 'none';
        }
      }

      renderUsersTable();
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center py-4 text-danger">加载失败: ${esc(err.message)}</td></tr>`;
    }
  }

  function loadRulesAndUsersView() {
    if (currentRulesUsersSubtab === 'phrases') {
      fetchPhrases();
    } else if (currentRulesUsersSubtab === 'outreach') {
      fetchDormantFriends();
      fetchOutreachCampaigns();
    } else {
      fetchUsers();
    }
  }

  function setupRulesAndUsersView() {
    const pills = document.querySelectorAll('#rules-users-subtab-pills .seg-tab');
    pills.forEach((pill) => {
      pill.addEventListener('click', () => {
        pills.forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        currentRulesUsersSubtab = pill.getAttribute('data-subtab') || 'users';
        const tabP = document.getElementById('rules-users-tab-phrases');
        const tabU = document.getElementById('rules-users-tab-users');
        const tabO = document.getElementById('rules-users-tab-outreach');
        if (tabP) tabP.style.display = currentRulesUsersSubtab === 'phrases' ? 'block' : 'none';
        if (tabU) tabU.style.display = currentRulesUsersSubtab === 'users' ? 'block' : 'none';
        if (tabO) tabO.style.display = currentRulesUsersSubtab === 'outreach' ? 'block' : 'none';
        const btnBatch = document.getElementById('btn-batch-infer-nicknames');
        if (btnBatch) btnBatch.style.display = currentRulesUsersSubtab === 'users' ? 'inline-flex' : 'none';
        loadRulesAndUsersView();
      });
    });

    document.getElementById('btn-refresh-rules-users')?.addEventListener('click', loadRulesAndUsersView);

    document.getElementById('user-search-input')?.addEventListener('input', () => renderUsersTable());

    const uFilters = document.querySelectorAll('#users-filter-group .filter-pill');
    uFilters.forEach((btn) => {
      btn.addEventListener('click', () => {
        uFilters.forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        currentUsersFilter = btn.getAttribute('data-ufilter') || 'all';
        fetchUsers();
      });
    });

    // Batch scan frequent commenters' walls
    const btnBatch = document.getElementById('btn-batch-infer-nicknames');
    if (btnBatch) {
      btnBatch.addEventListener('click', async () => {
        const orig = btnBatch.textContent;
        btnBatch.disabled = true;
        btnBatch.textContent = '⏳ 正在批量扫描常互评主页...';
        try {
          const res = await fetch('/api/users/nickname/infer-batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ limit: 5 })
          });
          const data = await res.json();
          if (data.success) {
            toast(data.message || '批量扫描完成', data.foundCount > 0 ? 'success' : 'info');
            fetchUsers();
          } else {
            toast(data.error || '批量扫描失败', 'danger');
          }
        } catch (err) {
          toast('批量扫描请求失败: ' + err.message, 'danger');
        } finally {
          btnBatch.disabled = false;
          btnBatch.textContent = orig;
        }
      });
    }

    document.getElementById('btn-manual-blacklist-add')?.addEventListener('click', async () => {
      const inp = document.getElementById('manual-blacklist-steamid');
      const steamId = inp ? inp.value.trim() : '';
      if (!steamId) {
        toast('请输入要拉黑的 SteamID64', 'warning');
        return;
      }
      try {
        const res = await fetch('/api/users/blacklist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ steamId, blacklisted: true })
        });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '已加入黑名单', 'success');
          if (inp) inp.value = '';
          fetchUsers();
        } else {
          toast(data.error || '操作失败', 'danger');
        }
      } catch (err) {
        toast('请求失败: ' + err.message, 'danger');
      }
    });

    // Event delegation for phrases table
    document.getElementById('phrases-table-body')?.addEventListener('click', async (e) => {
      const toggleBtn = e.target.closest('.btn-phrase-toggle');
      if (toggleBtn) {
        const phrase = toggleBtn.getAttribute('data-phrase');
        const nextStatus = toggleBtn.getAttribute('data-next');
        const res = await fetch('/api/phrases/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phrase, status: nextStatus })
        });
        const data = await res.json();
        if (data.success) {
          toast(`短语「${phrase}」状态已更新为 ${nextStatus}`, 'success');
          fetchPhrases();
        }
        return;
      }
      const delBtn = e.target.closest('.btn-phrase-delete');
      if (delBtn) {
        const phrase = delBtn.getAttribute('data-phrase');
        if (!confirm(`确定删除学习短语「${phrase}」吗？`)) return;
        const res = await fetch('/api/phrases/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phrase })
        });
        const data = await res.json();
        if (data.success) {
          toast(`已删除短语「${phrase}」`, 'info');
          fetchPhrases();
        }
      }
    });

    // Event delegation for users & wall-nickname table
    document.getElementById('users-table-body')?.addEventListener('click', async (e) => {
      const inferBtn = e.target.closest('.btn-user-infer');
      if (inferBtn) {
        const steamId = inferBtn.getAttribute('data-sid');
        const userObj = cachedUsersList.find((x) => x.steam_id === steamId);
        await triggerSingleUserWallInfer(
          {
            steamId,
            profileUrl: userObj?.profile_url || '',
            displayName: userObj?.display_name || ''
          },
          inferBtn
        );
        return;
      }

      const editBtn = e.target.closest('.btn-user-nick-edit');
      if (editBtn) {
        const steamId = editBtn.getAttribute('data-sid');
        const userObj = cachedUsersList.find((x) => x.steam_id === steamId) || { steam_id: steamId };
        openNicknameModal(userObj);
        return;
      }

      const accBtn = e.target.closest('.btn-nick-accept');
      if (accBtn) {
        const steamId = accBtn.getAttribute('data-sid');
        const res = await fetch('/api/users/nickname/set', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ steamId, mode: 'accept_inferred' })
        });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '已采纳称呼', 'success');
          fetchUsers();
        } else {
          toast(data.error || '采纳失败', 'danger');
        }
        return;
      }

      const rejBtn = e.target.closest('.btn-nick-reject');
      if (rejBtn) {
        const steamId = rejBtn.getAttribute('data-sid');
        const res = await fetch('/api/users/nickname/set', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ steamId, mode: 'reject_inferred' })
        });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '已忽略该拟定称呼', 'info');
          fetchUsers();
        }
        return;
      }

      const blBtn = e.target.closest('.btn-user-bl');
      if (blBtn) {
        const steamId = blBtn.getAttribute('data-sid');
        const blacklisted = blBtn.getAttribute('data-next') === '1';
        const res = await fetch('/api/users/blacklist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ steamId, blacklisted })
        });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '已更新黑名单', 'success');
          fetchUsers();
        }
        return;
      }

      const favBtn = e.target.closest('.btn-user-fav');
      if (favBtn) {
        const steamId = favBtn.getAttribute('data-sid');
        const favorite = favBtn.getAttribute('data-next') === '1';
        const res = await fetch('/api/users/favorite', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ steamId, favorite })
        });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '已更新星标状态', 'success');
          fetchUsers();
        }
      }
    });
  }

  // ------------------------------------------------------------------------
  // 5. SSE Live Log Stream Helper
  // ------------------------------------------------------------------------
  function connectLogStream(onLogEntry) {
    if (typeof EventSource === 'undefined') return;
    disconnectLogStream();
    try {
      logEventSource = new EventSource('/api/events');
      logEventSource.addEventListener('log', (evt) => {
        try {
          const entry = JSON.parse(evt.data);
          if (entry && typeof onLogEntry === 'function') {
            onLogEntry(entry);
          }
        } catch {}
      });
    } catch {}
  }

  function disconnectLogStream() {
    if (logEventSource) {
      try { logEventSource.close(); } catch {}
      logEventSource = null;
    }
  }

  // ------------------------------------------------------------------------
  // 6. V2.2 Custom Monitored Artwork / Screenshot Boards Manager
  // ------------------------------------------------------------------------
  async function fetchBoards() {
    const tbody = document.getElementById('boards-table-body');
    if (!tbody) return;
    try {
      const res = await fetch('/api/boards');
      const data = await res.json();
      if (!data.success) return;
      renderBoardsTable(Array.isArray(data.boards) ? data.boards : []);
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="4" class="text-center py-3 text-danger">加载监控板失败: ${esc(err.message)}</td></tr>`;
    }
  }

  function renderBoardsTable(boards) {
    const tbody = document.getElementById('boards-table-body');
    if (!tbody) return;
    if (!boards || boards.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" class="text-center py-3 text-muted">尚未添加自定义艺术作品 / 截图监控板</td></tr>';
      return;
    }

    tbody.innerHTML = boards
      .map((b) => {
        const isEnabled = Number(b.enabled) === 1;
        const isBaselineDone = Number(b.baseline_completed) === 1;
        const href = safeUrl(b.url);
        const titleHtml = href
          ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" class="profile-link"><b>${esc(b.title || `Steam 作品 #${b.published_file_id}`)}</b> ↗</a>`
          : `<b>${esc(b.title || `Steam 作品 #${b.published_file_id}`)}</b>`;
        const bKey = esc(b.board_key);

        return `
          <tr>
            <td>
              <div>${titleHtml}</div>
              <div class="board-url-sub">ID: <code>${esc(b.published_file_id)}</code> · 作者: <span class="font-mono">${esc(b.owner_steam_id)}</span></div>
              ${b.last_error ? `<div class="text-xs text-danger mt-1">最近异常: ${esc(b.last_error)}</div>` : ''}
            </td>
            <td>
              <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start;">
                <span class="badge ${isEnabled ? 'badge-success' : 'badge-secondary'}">${isEnabled ? '🟢 监控中' : '⏸️ 已暂停'}</span>
                <span class="badge ${isBaselineDone ? 'badge-info' : 'badge-warning'}">${isBaselineDone ? '🛡️ 基线已保护' : '待首次建基线'}</span>
              </div>
            </td>
            <td>
              <div class="text-sm">共 <b>${Number(b.total_comments_count || 0)}</b> 条留言</div>
              <div class="text-xs text-muted">最近巡检: ${esc(fmtDate(b.last_polled_at))}</div>
            </td>
            <td>
              <div class="row-action-group">
                <button type="button" class="btn btn-xs btn-secondary btn-board-scan" data-key="${bKey}">🔍 巡检</button>
                <button type="button" class="btn btn-xs ${isEnabled ? 'btn-warning' : 'btn-success'} btn-board-toggle" data-key="${bKey}" data-next="${isEnabled ? '0' : '1'}">${isEnabled ? '暂停' : '启用'}</button>
                <button type="button" class="btn btn-xs btn-outline-danger btn-board-delete" data-key="${bKey}">移除</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function setupBoardsHandlers() {
    const btnAdd = document.getElementById('btn-board-add');
    const inpAdd = document.getElementById('board-add-input');
    if (btnAdd && inpAdd) {
      btnAdd.addEventListener('click', async () => {
        const urlOrId = inpAdd.value.trim();
        if (!urlOrId) {
          toast('请先粘贴 Steam 艺术作品 / 截图链接或作品 ID', 'warning');
          return;
        }
        const orig = btnAdd.textContent;
        btnAdd.disabled = true;
        btnAdd.textContent = '⏳ 识别并建基线中...';
        try {
          const res = await fetch('/api/boards', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ urlOrId })
          });
          const data = await res.json();
          if (data.success) {
            toast(data.message || '作品监控板已添加', 'success');
            inpAdd.value = '';
            fetchBoards();
          } else {
            toast(data.error || '添加失败', 'danger');
          }
        } catch (err) {
          toast('请求失败: ' + err.message, 'danger');
        } finally {
          btnAdd.disabled = false;
          btnAdd.textContent = orig;
        }
      });
    }

    const btnScanAll = document.getElementById('btn-boards-scan-all');
    if (btnScanAll) {
      btnScanAll.addEventListener('click', async () => {
        const orig = btnScanAll.textContent;
        btnScanAll.disabled = true;
        btnScanAll.textContent = '⏳ 巡检中...';
        try {
          const res = await fetch('/api/boards/scan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
          });
          const data = await res.json();
          if (data.success) {
            toast(data.message || '巡检完成', 'success');
            if (Array.isArray(data.boards)) renderBoardsTable(data.boards);
            else fetchBoards();
          } else {
            toast(data.error || '巡检失败', 'danger');
          }
        } catch (err) {
          toast('巡检失败: ' + err.message, 'danger');
        } finally {
          btnScanAll.disabled = false;
          btnScanAll.textContent = orig;
        }
      });
    }

    document.getElementById('boards-table-body')?.addEventListener('click', async (e) => {
      const scanBtn = e.target.closest('.btn-board-scan');
      if (scanBtn) {
        const boardKey = scanBtn.getAttribute('data-key');
        scanBtn.disabled = true;
        try {
          const res = await fetch('/api/boards/scan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ boardKey })
          });
          const data = await res.json();
          if (data.success) {
            toast(data.message || '巡检完成', 'success');
            fetchBoards();
          } else {
            toast(data.error || '巡检失败', 'danger');
          }
        } catch (err) {
          toast('请求失败: ' + err.message, 'danger');
        } finally {
          scanBtn.disabled = false;
        }
        return;
      }

      const toggleBtn = e.target.closest('.btn-board-toggle');
      if (toggleBtn) {
        const boardKey = toggleBtn.getAttribute('data-key');
        const enabled = toggleBtn.getAttribute('data-next') === '1';
        const res = await fetch('/api/boards/toggle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ boardKey, enabled })
        });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '状态已更新', 'info');
          fetchBoards();
        }
        return;
      }

      const delBtn = e.target.closest('.btn-board-delete');
      if (delBtn) {
        const boardKey = delBtn.getAttribute('data-key');
        if (!confirm('确定移除该自定义作品监控板吗？（已记录的历史留言保留在数据库中）')) return;
        const res = await fetch('/api/boards/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ boardKey })
        });
        const data = await res.json();
        if (data.success) {
          toast('已移除监控板', 'info');
          fetchBoards();
        }
      }
    });
  }

  // ------------------------------------------------------------------------
  // 7. V2.2 Dormant Frequent Friends Recall & Anti-Ban Staggered Outreach
  // ------------------------------------------------------------------------
  let cachedDormantFriends = [];
  const selectedOutreachSteamIds = new Set();
  let lastOutreachPreviewItems = [];
  let outreachTemplatesInitialized = false;
  let activeDetailCampaignId = null;

  function updateOutreachSelectedCounter() {
    const el = document.getElementById('outreach-selected-count');
    if (el) el.textContent = String(selectedOutreachSteamIds.size);
    const allChk = document.getElementById('outreach-select-all');
    if (allChk && cachedDormantFriends.length > 0) {
      allChk.checked = cachedDormantFriends.every((f) => selectedOutreachSteamIds.has(f.steam_id));
    } else if (allChk) {
      allChk.checked = false;
    }
  }

  function renderDormantFriendsTable() {
    const tbody = document.getElementById('outreach-dormant-body');
    if (!tbody) return;
    if (!cachedDormantFriends.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">当前筛选条件下暂无符合条件的老友（可适当调低未互动天数或互评次数）</td></tr>';
      updateOutreachSelectedCounter();
      return;
    }

    tbody.innerHTML = cachedDormantFriends
      .map((u) => {
        const sid = esc(u.steam_id);
        const checked = selectedOutreachSteamIds.has(u.steam_id) ? 'checked' : '';
        const disp = u.display_name || u.steam_id || 'Steam老友';
        const href = safeUrl(u.profile_url);
        const nameHtml = href
          ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer" class="profile-link"><b>${esc(disp)}</b></a>`
          : `<b>${esc(disp)}</b>`;
        const nickHtml = u.effective_nickname
          ? `<span class="nickname-pill ${u.effective_nickname_source === 'manual' ? 'src-manual' : u.effective_nickname_source === 'wall_inferred' ? 'src-wall' : 'src-local'}">${esc(u.effective_nickname)}</span>`
          : '<span class="nickname-pill src-none">无称呼（自动去称呼）</span>';
        const redirectHint = u.redirect_board_url
          ? `<div class="text-xs text-accent mt-1">🎨 已缓存作品板：${esc(u.redirect_board_title || '艺术作品')}</div>`
          : '';
        const favBadge = Number(u.favorite) === 1 ? ' <span class="badge badge-warning">⭐ 星标</span>' : '';

        return `
          <tr>
            <td><input type="checkbox" class="outreach-friend-chk" data-sid="${sid}" ${checked}></td>
            <td>
              <div>${nameHtml}${favBadge}</div>
              <small class="text-muted font-mono">${sid}</small>
            </td>
            <td>${nickHtml}</td>
            <td>
              <div>互评 <b>${Number(u.interaction_count || 0)}</b> 次 · 已回 <b>${Number(u.replied_count || 0)}</b> 次</div>
              <span class="days-inactive-pill">⏳ 已阔别 ${Number(u.days_inactive || 0)} 天</span>
            </td>
            <td>
              <div class="text-xs text-muted">最近互动: ${esc(fmtDate(u.last_interaction_at))}</div>
              ${u.last_outreach_at ? `<div class="text-xs text-muted">上次召回: ${esc(fmtDate(u.last_outreach_at))}</div>` : ''}
              ${redirectHint}
            </td>
          </tr>
        `;
      })
      .join('');
    updateOutreachSelectedCounter();
  }

  async function fetchDormantFriends() {
    const tbody = document.getElementById('outreach-dormant-body');
    if (!tbody) return;
    const inactiveDays = parseInt(document.getElementById('outreach-inactive-days')?.value || '30', 10) || 30;
    const minInter = parseInt(document.getElementById('outreach-min-inter')?.value || '3', 10) || 3;
    const minReplied = parseInt(document.getElementById('outreach-min-replied')?.value || '1', 10) || 0;
    const excludeDays = parseInt(document.getElementById('outreach-exclude-days')?.value || '30', 10) || 0;
    const onlyFavs = Boolean(document.getElementById('outreach-only-favs')?.checked);

    tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">正在筛选久未光顾的老友...</td></tr>';
    try {
      const qs = new URLSearchParams({
        inactiveDays: String(inactiveDays),
        minInteractions: String(minInter),
        minReplied: String(minReplied),
        excludeContactedWithinDays: String(excludeDays),
        onlyFavorites: onlyFavs ? '1' : '0',
        limit: '80'
      });
      const res = await fetch(`/api/outreach/dormant-friends?${qs.toString()}`);
      const data = await res.json();
      if (!data.success) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-center py-4 text-danger">${esc(data.error || '筛选失败')}</td></tr>`;
        return;
      }
      cachedDormantFriends = Array.isArray(data.friends) ? data.friends : [];
      // Remove selections no longer in list
      const validSet = new Set(cachedDormantFriends.map((f) => f.steam_id));
      for (const sid of Array.from(selectedOutreachSteamIds)) {
        if (!validSet.has(sid)) selectedOutreachSteamIds.delete(sid);
      }

      if (!outreachTemplatesInitialized && Array.isArray(data.defaultTemplates) && data.defaultTemplates.length > 0) {
        const tplEl = document.getElementById('outreach-templates-input');
        if (tplEl && !tplEl.value.trim()) {
          tplEl.value = data.defaultTemplates.join('\n---\n');
        }
        outreachTemplatesInitialized = true;
      }

      renderDormantFriendsTable();
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center py-4 text-danger">筛选失败: ${esc(err.message)}</td></tr>`;
    }
  }

  function renderOutreachPreviewTable(items) {
    const box = document.getElementById('outreach-preview-box');
    const tbody = document.getElementById('outreach-preview-body');
    if (!box || !tbody) return;
    if (!items || items.length === 0) {
      box.style.display = 'none';
      tbody.innerHTML = '';
      return;
    }
    box.style.display = 'block';
    tbody.innerHTML = items
      .map((item, idx) => {
        const deliverHint = item.redirectBoardUrl
          ? '<span class="badge-chip chip-board">🎨 优先作品板</span>'
          : '<span class="badge badge-secondary">主页（禁评自动跳作品）</span>';
        return `
          <tr>
            <td>
              <div><b>${esc(item.displayName)}</b></div>
              <small class="text-muted">${item.nicknameUsed ? `称呼：${esc(item.nicknameUsed)}` : '无专属称呼'} · 阔别 ${Number(item.daysInactive || 0)} 天</small>
            </td>
            <td><small class="font-mono">${esc(fmtDate(item.scheduledAt))}</small></td>
            <td>
              <input type="text" class="form-control outreach-preview-msg-input" data-idx="${idx}" data-sid="${esc(item.steamId)}" value="${esc(item.messageText)}">
            </td>
            <td>${deliverHint}</td>
          </tr>
        `;
      })
      .join('');
  }

  async function generateOutreachPreview() {
    const steamIds = Array.from(selectedOutreachSteamIds);
    if (steamIds.length === 0) {
      toast('请先在上方勾选至少 1 位久未联系的老友', 'warning');
      return;
    }
    const templates = document.getElementById('outreach-templates-input')?.value || '';
    const minDelaySec = Math.max(45, parseInt(document.getElementById('outreach-min-delay')?.value || '90', 10) || 90);
    const maxDelaySec = Math.max(minDelaySec, parseInt(document.getElementById('outreach-max-delay')?.value || '240', 10) || 240);
    const useAiVariation = Boolean(document.getElementById('outreach-use-ai')?.checked);

    const btn = document.getElementById('btn-outreach-preview');
    const orig = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = useAiVariation ? '⏳ AI 润色预览生成中...' : '⏳ 生成预览中...';
    }
    try {
      const res = await fetch('/api/outreach/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steamIds, templates, useAiVariation, minDelaySec, maxDelaySec })
      });
      const data = await res.json();
      if (data.success && Array.isArray(data.items)) {
        lastOutreachPreviewItems = data.items;
        renderOutreachPreviewTable(data.items);
        toast(`已生成 ${data.items.length} 位老友的逐条预览与错峰排程，核对后可点确认入队`, 'success');
      } else {
        toast(data.error || '生成预览失败', 'danger');
      }
    } catch (err) {
      toast('生成预览失败: ' + err.message, 'danger');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = orig;
      }
    }
  }

  async function launchOutreachCampaign() {
    const steamIds = Array.from(selectedOutreachSteamIds);
    if (steamIds.length === 0 && lastOutreachPreviewItems.length === 0) {
      toast('请先勾选至少 1 位老友并生成预览', 'warning');
      return;
    }

    const previewInputs = Array.from(document.querySelectorAll('.outreach-preview-msg-input'));
    const customItems = previewInputs
      .map((inp) => ({
        steamId: inp.getAttribute('data-sid') || '',
        messageText: inp.value.trim()
      }))
      .filter((x) => x.steamId && x.messageText);

    const count = customItems.length > 0 ? customItems.length : steamIds.length;
    if (!confirm(`确认将 ${count} 位老友加入防风控错峰召回队列吗？\n\n系统将在后台按设定随机间隔逐条发送，不影响正常实时回评，随时可暂停或取消。`)) {
      return;
    }

    const name = document.getElementById('outreach-campaign-name')?.value?.trim() || '';
    const templates = document.getElementById('outreach-templates-input')?.value || '';
    const minDelaySec = Math.max(45, parseInt(document.getElementById('outreach-min-delay')?.value || '90', 10) || 90);
    const maxDelaySec = Math.max(minDelaySec, parseInt(document.getElementById('outreach-max-delay')?.value || '240', 10) || 240);
    const useAiVariation = Boolean(document.getElementById('outreach-use-ai')?.checked);

    const btn = document.getElementById('btn-outreach-launch');
    const orig = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ 入队中...';
    }

    try {
      const payload = {
        name,
        templates,
        useAiVariation: customItems.length > 0 ? false : useAiVariation,
        minDelaySec,
        maxDelaySec
      };
      if (customItems.length > 0) payload.customItems = customItems;
      else payload.steamIds = steamIds;

      const res = await fetch('/api/outreach/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success) {
        toast(data.message || '老友召回批次已入队', 'success');
        selectedOutreachSteamIds.clear();
        lastOutreachPreviewItems = [];
        renderOutreachPreviewTable([]);
        renderDormantFriendsTable();
        fetchOutreachCampaigns(data.campaign?.campaign_id);
      } else {
        toast(data.error || '创建批次失败', 'danger');
      }
    } catch (err) {
      toast('创建批次失败: ' + err.message, 'danger');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = orig;
      }
    }
  }

  async function fetchOutreachCampaigns(detailCampaignId) {
    const tbody = document.getElementById('outreach-campaigns-body');
    if (!tbody) return;
    const cid = detailCampaignId !== undefined ? detailCampaignId : activeDetailCampaignId;
    try {
      const url = cid
        ? `/api/outreach/campaigns?campaignId=${encodeURIComponent(cid)}`
        : '/api/outreach/campaigns';
      const res = await fetch(url);
      const data = await res.json();
      if (!data.success) return;
      renderOutreachCampaigns(Array.isArray(data.campaigns) ? data.campaigns : []);
      if (cid && Array.isArray(data.tasks)) {
        renderOutreachCampaignDetail(cid, data.tasks);
      }
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-center py-4 text-danger">加载失败: ${esc(err.message)}</td></tr>`;
    }
  }

  function renderOutreachCampaigns(campaigns) {
    const tbody = document.getElementById('outreach-campaigns-body');
    if (!tbody) return;
    if (!campaigns || campaigns.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="text-center py-4 text-muted">暂无老友召回批次记录</td></tr>';
      return;
    }

    tbody.innerHTML = campaigns
      .map((c) => {
        const total = Math.max(1, Number(c.total_count || 0));
        const sent = Number(c.sent_count || 0);
        const mod = Number(c.moderation_count || 0);
        const pending = Number(c.pending_count || 0);
        const failed = Number(c.failed_count || 0);
        const pct = Math.min(100, Math.round(((sent + mod) / total) * 100));
        const cid = esc(c.campaign_id);
        const statusMap = {
          running: '<span class="badge badge-info">🚀 缓发中</span>',
          paused: '<span class="badge badge-warning">⏸️ 已暂停</span>',
          completed: '<span class="badge badge-success">✅ 已完成</span>',
          cancelled: '<span class="badge badge-secondary">✖ 已取消</span>'
        };

        return `
          <tr>
            <td>
              <div><b>${esc(c.name)}</b></div>
              <small class="text-muted">${esc(fmtDate(c.created_at))}</small>
            </td>
            <td>
              <div class="outreach-progress-wrap">
                <div class="outreach-progress-bar"><div class="outreach-progress-fill" style="width:${pct}%"></div></div>
                <div class="text-xs text-muted mt-1">成功 ${sent}${mod ? ` · 审核中 ${mod}` : ''} · 待发 ${pending}${failed ? ` · 失败 ${failed}` : ''} / 共 ${c.total_count}</div>
              </div>
            </td>
            <td><small class="font-mono">${Number(c.min_delay_sec || 90)}~${Number(c.max_delay_sec || 240)}s</small></td>
            <td>${statusMap[c.status] || esc(c.status)}</td>
            <td>
              <div class="row-action-group">
                <button type="button" class="btn btn-xs btn-secondary btn-outreach-detail" data-cid="${cid}">📋 明细</button>
                ${c.status === 'running' ? `<button type="button" class="btn btn-xs btn-warning btn-outreach-pause" data-cid="${cid}">暂停</button>` : ''}
                ${c.status === 'paused' ? `<button type="button" class="btn btn-xs btn-success btn-outreach-resume" data-cid="${cid}">恢复</button>` : ''}
                ${(c.status === 'running' || c.status === 'paused') ? `<button type="button" class="btn btn-xs btn-outline-danger btn-outreach-cancel" data-cid="${cid}">取消剩余</button>` : ''}
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function renderOutreachCampaignDetail(campaignId, tasks) {
    const box = document.getElementById('outreach-campaign-detail-box');
    if (!box) return;
    activeDetailCampaignId = campaignId;
    box.style.display = 'block';
    const rows = (tasks || [])
      .map((t) => {
        const stMap = {
          scheduled: '<span class="badge badge-secondary">待发送</span>',
          sending: '<span class="badge badge-info">发送中</span>',
          sent: '<span class="badge badge-success">✅ 已送达</span>',
          submitted_moderation_pending: '<span class="badge badge-warning">审核中</span>',
          uncertain_send_state: '<span class="badge badge-warning">待确认</span>',
          failed: '<span class="badge badge-danger">失败</span>',
          cancelled: '<span class="badge badge-secondary">已取消</span>'
        };
        const redirectHref = t.resolved_target_type === 'published_file' ? safeUrl(t.resolved_target_url) : '';
        const targetBadge = t.resolved_target_type === 'published_file'
          ? (redirectHref
              ? ` <a href="${esc(redirectHref)}" target="_blank" rel="noopener noreferrer" class="badge-chip chip-redirect">↪ 作品送达</a>`
              : ' <span class="badge-chip chip-redirect">↪ 作品送达</span>')
          : '';
        return `
          <tr>
            <td><b>${esc(t.display_name || t.steam_id)}</b><div class="text-xs text-muted font-mono">${esc(t.steam_id)}</div></td>
            <td class="text-break">${esc(t.message_text)}</td>
            <td>${stMap[t.status] || esc(t.status)}${targetBadge}${t.error_message ? `<div class="text-xs text-danger mt-1">${esc(t.error_message)}</div>` : ''}</td>
            <td><small>${esc(fmtDate(t.sent_at || t.scheduled_at))}</small></td>
          </tr>
        `;
      })
      .join('');

    box.innerHTML = `
      <div class="outreach-detail-header">
        <span class="text-sm font-semibold">📋 批次明细 <code>${esc(campaignId)}</code>（共 ${(tasks || []).length} 条）</span>
        <button type="button" class="btn btn-xs btn-secondary" id="btn-close-outreach-detail">收起明细</button>
      </div>
      <div class="table-responsive mt-2">
        <table class="data-table">
          <thead>
            <tr><th>老友</th><th>发送文案</th><th>状态</th><th>计划 / 完成时间</th></tr>
          </thead>
          <tbody>${rows || '<tr><td colspan="4" class="text-center text-muted">无明细</td></tr>'}</tbody>
        </table>
      </div>
    `;
    document.getElementById('btn-close-outreach-detail')?.addEventListener('click', () => {
      activeDetailCampaignId = null;
      box.style.display = 'none';
    });
  }

  function setupOutreachHandlers() {
    // Quick inactive-days preset pills
    const dayPills = document.querySelectorAll('#outreach-days-pills .filter-pill');
    dayPills.forEach((pill) => {
      pill.addEventListener('click', () => {
        dayPills.forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        const days = pill.getAttribute('data-days') || '30';
        const inp = document.getElementById('outreach-inactive-days');
        if (inp) inp.value = days;
        fetchDormantFriends();
      });
    });

    document.getElementById('btn-outreach-filter')?.addEventListener('click', fetchDormantFriends);
    document.getElementById('outreach-only-favs')?.addEventListener('change', fetchDormantFriends);

    document.getElementById('outreach-select-all')?.addEventListener('change', (e) => {
      const checked = Boolean(e.target.checked);
      selectedOutreachSteamIds.clear();
      if (checked) {
        for (const f of cachedDormantFriends.slice(0, 50)) {
          selectedOutreachSteamIds.add(f.steam_id);
        }
      }
      renderDormantFriendsTable();
    });

    document.getElementById('btn-outreach-select-all')?.addEventListener('click', () => {
      selectedOutreachSteamIds.clear();
      for (const f of cachedDormantFriends.slice(0, 50)) {
        selectedOutreachSteamIds.add(f.steam_id);
      }
      renderDormantFriendsTable();
    });

    document.getElementById('btn-outreach-clear-sel')?.addEventListener('click', () => {
      selectedOutreachSteamIds.clear();
      renderDormantFriendsTable();
    });

    document.getElementById('outreach-dormant-body')?.addEventListener('change', (e) => {
      const chk = e.target.closest('.outreach-friend-chk');
      if (!chk) return;
      const sid = chk.getAttribute('data-sid');
      if (!sid) return;
      if (chk.checked) {
        if (selectedOutreachSteamIds.size >= 50) {
          chk.checked = false;
          toast('单批防风控上限为 50 位老友', 'warning');
          return;
        }
        selectedOutreachSteamIds.add(sid);
      } else {
        selectedOutreachSteamIds.delete(sid);
      }
      updateOutreachSelectedCounter();
    });

    document.getElementById('btn-outreach-insert-nick')?.addEventListener('click', () => {
      const ta = document.getElementById('outreach-templates-input');
      if (!ta) return;
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      ta.value = ta.value.slice(0, start) + '{nickname}' + ta.value.slice(end);
      ta.focus();
      ta.setSelectionRange(start + 10, start + 10);
    });

    document.getElementById('btn-outreach-preview')?.addEventListener('click', generateOutreachPreview);
    document.getElementById('btn-outreach-launch')?.addEventListener('click', launchOutreachCampaign);
    document.getElementById('btn-outreach-campaigns-refresh')?.addEventListener('click', () => fetchOutreachCampaigns());

    document.getElementById('outreach-campaigns-body')?.addEventListener('click', async (e) => {
      const detailBtn = e.target.closest('.btn-outreach-detail');
      if (detailBtn) {
        const cid = detailBtn.getAttribute('data-cid');
        if (cid) fetchOutreachCampaigns(cid);
        return;
      }

      const actBtn = e.target.closest('.btn-outreach-pause, .btn-outreach-resume, .btn-outreach-cancel');
      if (!actBtn) return;
      const cid = actBtn.getAttribute('data-cid');
      if (!cid) return;
      const action = actBtn.classList.contains('btn-outreach-pause')
        ? 'pause'
        : actBtn.classList.contains('btn-outreach-resume')
          ? 'resume'
          : 'cancel';

      if (action === 'cancel' && !confirm('确认取消该批次中所有尚未发送的老友召回任务？')) return;
      try {
        const res = await fetch(`/api/outreach/campaigns/${encodeURIComponent(cid)}/${action}`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          toast(data.message || '操作成功', 'success');
          fetchOutreachCampaigns();
        } else {
          toast(data.error || '操作失败', 'danger');
        }
      } catch (err) {
        toast('请求失败: ' + err.message, 'danger');
      }
    });
  }

  function setupBoardsAndOutreach() {
    setupBoardsHandlers();
    setupOutreachHandlers();
  }

  global.SteamBotV2 = {
    safeUrl,
    setupShellEnhancements,
    renderEngineBadge,
    fetchQrAuthStatus,
    startQrLogin,
    stopQrPolling,
    setupQrAuthHandlers,
    openNicknameModal,
    bindTaskModalActions,
    setupRulesAndUsersView,
    loadRulesAndUsersView,
    fetchUsers,
    setupBoardsAndOutreach,
    fetchBoards,
    fetchDormantFriends,
    fetchOutreachCampaigns,
    connectLogStream,
    disconnectLogStream
  };
})(window);
