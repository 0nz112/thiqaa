/* Thiqa Mini App — public/shift.js */

window.ShiftCheck = (() => {
  'use strict';

  let uploading = false;

  const target = group =>
    group
      ? 'مجموعة الإدارة على تيليجرام'
      : 'حساب المدير الخاص على تيليجرام';

  function card(state) {
    if (!state) return '';

    return `
      <section data-identity dir="rtl" lang="ar"
        style="text-align:right;background:#102b32;
        color:white;margin:12px 0;padding:16px;
        border-radius:16px">

        <b style="color:#83efce">
          تأكيد الهوية
        </b>

        <p style="font-size:14px;line-height:1.65">
          التقط صورة أمامية للتوثيق.
          عند الضغط على إرسال، ستصل الصورة مع اسمك
          ومعرّف تيليجرام والوقت إلى
          ${target(state.group)}.
          لا نطلب موقعك.
        </p>

        <input
          data-photo
          type="file"
          accept="image/*"
          capture="user"
          style="display:none"
        >

        <button
          type="button"
          class="btn btn-primary"
          data-open>
          تأكيد الهوية
        </button>

        <div data-actions
          style="display:none;gap:8px;flex-wrap:wrap">

          <button
            type="button"
            class="btn btn-primary"
            data-send>
            إرسال الصورة إلى ${target(state.group)}
          </button>

          <button
            type="button"
            class="btn"
            data-cancel>
            إلغاء
          </button>

        </div>

        <div role="status"
          style="margin-top:8px">
        </div>

      </section>
    `;
  }

  async function jpeg(file) {
    if (!file || file.size > 25 * 1024 * 1024) {
      throw Error();
    }

    const url = URL.createObjectURL(file);

    try {
      const img = new Image();

      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = url;
      });

      const w = img.naturalWidth;
      const h = img.naturalHeight;

      if (Math.min(w, h) < 240) {
        throw Error();
      }

      const canvas = document.createElement('canvas');

      const scale = Math.min(
        1,
        1440 / Math.max(w, h)
      );

      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);

      canvas.getContext('2d').drawImage(
        img,
        0,
        0,
        canvas.width,
        canvas.height
      );

      const image = await new Promise(done =>
        canvas.toBlob(done, 'image/jpeg', 0.85)
      );

      canvas.width = 0;
      canvas.height = 0;

      if (
        !image ||
        image.size < 512 ||
        image.size > 2097152
      ) {
        throw Error();
      }

      return image;

    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function show(root, message, ready = false) {
    root.querySelector('[role=status]')
      .textContent = message;

    root.querySelector('[data-open]')
      .style.display = ready ? 'none' : '';

    root.querySelector('[data-actions]')
      .style.display = ready ? 'flex' : 'none';

    if (!ready) {
      root.querySelector('[data-photo]').value = '';
    }
  }

  document.addEventListener('change', event => {
    const input = event.target;

    if (!input.matches?.('[data-identity] [data-photo]')) {
      return;
    }

    const root = input.closest('[data-identity]');

    if (input.files.length) {
      show(root, 'الصورة جاهزة ولم تُرسل بعد.', true);
    } else {
      show(root, 'لم تُرسل أي صورة.');
    }
  });

  document.addEventListener('click', async event => {
    const button = event.target.closest?.(
      '[data-identity] button'
    );

    if (!button || uploading) return;

    const root = button.closest('[data-identity]');
    const input = root.querySelector('[data-photo]');

    if (button.hasAttribute('data-cancel')) {
      return show(
        root,
        'أُلغيت العملية ولم تُرسل الصورة.'
      );
    }

    const auth = window.Telegram?.WebApp?.initData;

    if (!auth) {
      return show(
        root,
        'افتح المنصة من داخل تيليجرام.'
      );
    }

    if (button.hasAttribute('data-open')) {
      show(root, '');
      input.click();
      return;
    }

    if (
      !button.hasAttribute('data-send') ||
      !input.files.length
    ) {
      return;
    }

    uploading = true;

    const file = input.files[0];

    show(root, 'جارٍ تجهيز الصورة…');

    const open = root.querySelector('[data-open]');
    open.disabled = true;

    let started = false;

    const controller = new AbortController();

    let timer;

    try {
      const image = await jpeg(file);

      if (
        !root.isConnected ||
        document.hidden ||
        window.Telegram.WebApp.isActive === false
      ) {
        return show(
          root,
          'أُوقف الإرسال بعد مغادرة الصفحة.'
        );
      }

      show(root, 'جارٍ إرسال الصورة…');

      timer = setTimeout(
        () => controller.abort(),
        30000
      );

      started = true;

      const response = await fetch('/api/shift', {
        method: 'POST',
        body: image,
        signal: controller.signal,

        headers: {
          'Content-Type': 'image/jpeg',
          'X-Telegram-Init-Data': auth
        }
      });

      if (response.ok && (await response.json()).ok) {
        return show(
          root,
          '✅ تم إرسال الصورة للمراجعة.'
        );
      }

      const errors = {
        400: 'تعذّر قبول الصورة. التقط صورة جديدة.',
        401: 'أعد فتح التطبيق من تيليجرام.',
        403: 'التوثيق غير متاح لهذا الحساب.',
        409: 'هناك إرسال قيد التنفيذ.',
        413: 'حجم الصورة كبير.',
        429: 'طلبات كثيرة. حاول بعد قليل.',
        502: 'رفض تيليجرام الإرسال. تواصل مع الإدارة.'
      };

      show(
        root,
        errors[response.status] ||
        'تعذّر تأكيد الاستلام. راجع الإدارة.'
      );

    } catch {
      show(
        root,
        started
          ? 'تعذّر تأكيد الاستلام. راجع الإدارة.'
          : 'تعذّر تجهيز الصورة. حاول مرة أخرى.'
      );

    } finally {
      clearTimeout(timer);
      uploading = false;
      open.disabled = false;
    }
  });

  window.addEventListener('pagehide', () => {
    document.querySelectorAll('[data-identity]')
      .forEach(root => show(root, ''));
  });

  return { card };

})();
