window.__ModuleLoader__.load({
  id: 'dsh-plugin-sufe-portal',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const card = {
      display: 'flex',
      gap: '14px',
      alignItems: 'flex-start',
      padding: '10px 12px',
      border: '0.5px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28))',
      borderRadius: 'var(--dsw-radius-lg, 12px)',
      background: 'var(--dsw-alias-bg-base, transparent)',
      width: '100%',
      maxWidth: '620px',
      boxSizing: 'border-box',
    };
    const qr = {
      width: '220px',
      height: '220px',
      flex: 'none',
      borderRadius: '8px',
      background: '#fff',
      padding: '6px',
      imageRendering: 'pixelated',
      boxShadow: '0 1px 4px rgba(0,0,0,.10)',
    };
    const qrPlaceholder = {
      ...qr,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      border: '1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.4))',
      color: 'var(--dsw-alias-label-caption, #888)',
      fontSize: '12px',
      textAlign: 'center',
      boxSizing: 'border-box',
    };
    const col = {
      minWidth: 0,
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
      paddingTop: '2px',
    };
    const title = {
      fontSize: '14px',
      fontWeight: 600,
      lineHeight: 1.4,
      color: 'var(--dsw-alias-label-primary, inherit)',
    };
    const hint = {
      fontSize: '13px',
      lineHeight: 1.55,
      color: 'var(--dsw-alias-label-secondary, #555)',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
    };
    const link = {
      fontSize: '13px',
      color: 'var(--dsw-alias-label-link, #2f6fd0)',
      textDecoration: 'none',
      width: 'fit-content',
    };
    const mono = {
      fontFamily: 'var(--dsw-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)',
      fontSize: '12px',
      lineHeight: 1.5,
      color: 'var(--dsw-alias-label-caption, #888)',
      overflowWrap: 'anywhere',
    };
    const pending = {
      padding: '8px 2px',
      fontSize: '13px',
      color: 'var(--dsw-alias-label-secondary, #555)',
    };

    function textOf(block) {
      const content = block && block.content;
      if (!Array.isArray(content)) return '';
      return content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n');
    }

    function imageOf(block) {
      const content = block && block.content;
      if (!Array.isArray(content)) return null;
      const part = content.find((item) => item && item.type === 'image' && item.attachment);
      return part ? part.attachment : null;
    }

    /**
     * The SUFE auth result. A login result shows the live Web QR (the Host
     * serves the current GIF and rebuilds it when it expires); outside the Web
     * Host it falls back to the durable attachment image.
     */
    function SufeAuthView(props) {
      const { phase, block, loadImage } = props;
      const [tick, setTick] = React.useState(0);
      const [attachmentUrl, setAttachmentUrl] = React.useState(null);
      const [attachmentFailed, setAttachmentFailed] = React.useState(false);

      const meta = block && typeof block.meta === 'object' && block.meta !== null ? block.meta : {};
      const qrImageUrl = typeof meta.qrImageUrl === 'string' ? meta.qrImageUrl : null;
      const qrUrl = typeof meta.qrUrl === 'string' ? meta.qrUrl : null;
      const image = phase === 'result' ? imageOf(block) : null;

      React.useEffect(() => {
        if (phase !== 'result' || qrImageUrl || !image || typeof loadImage !== 'function') return undefined;
        let alive = true;
        setAttachmentFailed(false);
        loadImage(image)
          .then((url) => {
            if (alive) setAttachmentUrl(url);
          })
          .catch(() => {
            if (alive) setAttachmentFailed(true);
          });
        return () => {
          alive = false;
        };
      }, [phase, qrImageUrl, image && image.attachmentId, loadImage]);

      React.useEffect(() => {
        if (!qrImageUrl) return undefined;
        const timer = setInterval(() => setTick((value) => value + 1), 3000);
        return () => clearInterval(timer);
      }, [qrImageUrl]);

      if (phase === 'preparing' || phase === 'start') {
        return h('div', { style: pending }, '正在准备上财登录二维码…');
      }

      const text = textOf(block);
      if (meta.kind !== 'sufe-login') {
        return h(
          'div',
          { style: card },
          h(
            'div',
            { style: col },
            h('div', { style: title }, '上财登录态'),
            h('div', { style: hint }, text || '已完成。'),
          ),
        );
      }

      const src = qrImageUrl ? `${qrImageUrl}?v=${tick}` : attachmentUrl;
      return h(
        'div',
        { style: card },
        src
          ? h('img', { src, alt: '上财登录二维码', style: qr })
          : h('div', { style: qrPlaceholder }, attachmentFailed ? '图片加载失败，请打开实时二维码' : '二维码准备中…'),
        h(
          'div',
          { style: col },
          h('div', { style: title }, '上财门户扫码登录'),
          h('div', { style: hint }, '用「上财微门户」APP 或微信扫码。二维码会自动刷新，过期后自动换新。'),
          qrUrl
            ? h(
                'a',
                { href: qrUrl, target: '_blank', rel: 'noreferrer', style: link },
                '在新标签页打开实时二维码',
              )
            : null,
          meta.imagePath ? h('div', { style: mono }, meta.imagePath) : null,
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('tool.call.toolview', () =>
          ctx.slots.register(
            {
              name: 'tool.call.toolview',
              key: 'sufe_auth',
            },
            SufeAuthView,
          ),
        );
      },
    };
  },
});
