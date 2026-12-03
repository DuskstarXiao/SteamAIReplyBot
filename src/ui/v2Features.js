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
        if (tabP) tabP.style.display = currentRulesUsersSubtab === 'phrases' ? 'block' : 'none';
        if (tabU) tabU.style.display = currentRulesUsersSubtab === 'users' ? 'block' : 'none';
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
    connectLogStream,
    disconnectLogStream
  };
})(window);
