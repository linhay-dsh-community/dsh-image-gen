import { number, object, string } from 'zod'
import { IMAGE_PLUGIN, previewContribution } from '../preview-contract.js'

window.__ModuleLoader__.load({
  id: IMAGE_PLUGIN,
  factory: (require) => {
    const React = require('react')
    const { createElement: h, useEffect, useState, useSyncExternalStore } = React
    const dictionaries = {
      en: { generate: 'Generate image', edit: 'Edit image', complete: 'Image ready', running: 'Processing image…',
        loading: 'Loading image…', previewUnavailable: 'Image preview unavailable', previewFailed: 'Image preview failed', failed: 'Image processing failed' },
      zh: { generate: '生成图片', edit: '编辑图片', complete: '图片已就绪', running: '正在处理图片…',
        loading: '正在加载图片…', previewUnavailable: '图片预览不可用', previewFailed: '图片预览失败', failed: '图片处理失败' },
    }

    const remoteContribution = previewContribution({ number, object, string })

    const cssText = `
.ig-row{display:flex;flex-direction:column;align-items:flex-start;gap:8px;min-width:0;padding:2px 0 8px;color:var(--dsw-alias-label-secondary)}
.ig-head{display:flex;align-items:center;gap:8px;min-height:24px;max-width:100%;font-size:14px;line-height:24px}
.ig-title{flex:none;color:var(--dsw-alias-label-primary);font-weight:650}
.ig-sep{flex:none;width:3px;height:3px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.ig-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ig-link{border:0;padding:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit}
.ig-link:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}
.ig-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.ig-frame{max-width:min(360px,100%);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}
.ig-image{display:block;width:100%;height:auto;max-height:280px;object-fit:contain;background:transparent;cursor:pointer}
.ig-placeholder{min-width:160px;min-height:96px;display:grid;place-items:center;padding:16px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.ig-running{color:var(--dsw-alias-state-business-primary)}
`

    function parseArgs(argsRaw) {
      try {
        return JSON.parse(argsRaw)
      } catch {
        return undefined
      }
    }

    function pathFromContent(content) {
      if (!Array.isArray(content)) return undefined
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          const match = /<path>\s*(images\/\d+\.(?:jpe?g|png|webp|gif))\s*<\/path>/i.exec(block.text)
          if (match) return match[1]
        } else if (block?.type === 'tool-result') {
          const nested = pathFromContent(block.content)
          if (nested) return nested
        }
      }
      return undefined
    }

    function firstLine(text) {
      const value = String(text || '')
      const nl = value.indexOf('\n')
      return nl === -1 ? value : value.slice(0, nl)
    }

    function resultErrorText(block) {
      const content = Array.isArray(block?.content) ? block.content : []
      const texts = content
        .filter(item => item?.type === 'text' && typeof item.text === 'string')
        .map(item => item.text)
      return texts.join('\n').trim() || block.error?.message
    }

    function ImagePreview({ sessionId, path, preview, onOpen, t }) {
      const [src, setSrc] = useState(null)
      const [error, setError] = useState(null)
      useEffect(() => {
        let live = true
        let objectUrl
        setSrc(null)
        setError(null)
        if (!sessionId || !path || typeof preview !== 'function') {
          setError({ label: 'previewUnavailable' })
          return () => { live = false }
        }
        Promise.resolve(preview({ sessionId, path }))
          .then((result) => {
            if (!live) return
            if (!result?.ok) throw new Error(result?.error?.message)
            const mediaType = result.value.mediaType || 'image/jpeg'
            const binary = atob(result.value.data)
            const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
            if (typeof URL.createObjectURL === 'function') {
              objectUrl = URL.createObjectURL(new Blob([bytes], { type: mediaType }))
              setSrc(objectUrl)
              return
            }
            setSrc(`data:${mediaType};base64,${result.value.data}`)
          })
          .catch((failure) => {
            if (live) setError({ label: 'previewFailed', detail: failure instanceof Error ? failure.message : String(failure) })
          })
        return () => {
          live = false
          if (objectUrl) URL.revokeObjectURL(objectUrl)
        }
      }, [sessionId, path, preview])
      if (error) return h('div', { className: 'ig-error' }, t(error.label), error.detail ? ` — ${error.detail}` : '')
      if (!src) return h('div', { className: 'ig-frame' }, h('div', { className: 'ig-placeholder' }, t('loading')))
      return h('div', { className: 'ig-frame' }, h('img', {
        className: 'ig-image',
        src,
        alt: path,
        onClick: () => { onOpen?.(path) },
      }))
    }

    function ImageGenRow({
      toolName,
      phase,
      block,
      sessionId,
      openFile,
      preview,
      t,
    }) {
      const done = phase === 'result'
      const argsRaw = (done ? block.call?.argsRaw : block.argsRaw) || ''
      const args = parseArgs(argsRaw)
      const prompt = typeof args?.prompt === 'string' ? firstLine(args.prompt) : ''
      const path = done ? pathFromContent(block.content) : undefined
      const failed = done && block.isError === true
      const title = t(toolName === 'image_edit' ? 'edit' : 'generate')
      const failure = failed ? resultErrorText(block) : undefined
      const summary = failed ? t('failed') : path || prompt || t(done ? 'complete' : 'running')
      return h('div', { className: 'ig-row' },
        h('style', null, cssText),
        h('div', { className: 'ig-head' },
          h('span', { className: 'ig-title' }, title),
          h('span', { className: 'ig-sep', 'aria-hidden': true }),
          path && !failed
            ? h('button', {
              type: 'button',
              className: 'ig-link ig-summary',
              onClick: (event) => {
                event.stopPropagation()
                openFile?.(path)
              },
            }, path)
            : h('span', { className: `ig-summary${done ? '' : ' ig-running'}` }, summary),
        ),
        failure ? h('div', { className: 'ig-error' }, failure) : null,
        !failed && path
          ? h(ImagePreview, {
            sessionId,
            path,
            preview,
            onOpen: openFile,
            t,
          })
          : !done
            ? h('div', { className: 'ig-frame' }, h('div', { className: 'ig-placeholder ig-running' }, t('running')))
            : null,
      )
    }

    async function apply(ctx) {
      await ctx.remote.$mount(remoteContribution)
      ctx.effect(() => ctx.locale.register(IMAGE_PLUGIN, dictionaries))
      const t = ctx.locale.bind(IMAGE_PLUGIN)
      const subscribe = ctx.locale.subscribe.bind(ctx.locale)
      const snapshot = ctx.locale.getSnapshot.bind(ctx.locale)
      // The plugin both mounts and consumes this namespace. Declaring
      // `remote.imageGen` in `inject` would deadlock apply on a service that
      // only exists after $mount, so look the stub up instead of tracing it.
      const preview = async (request) => {
        const imageGen = ctx.get('remote.imageGen')
        if (typeof imageGen?.preview !== 'function') {
          throw new Error('image preview is unavailable')
        }
        return imageGen.preview(request)
      }
      function Row(props) {
        useSyncExternalStore(subscribe, snapshot, snapshot)
        return h(ImageGenRow, { ...props, preview, t })
      }
      ctx.slots.inject('tool.call.toolview', function* () {
        yield ctx.slots.register({ name: 'tool.call.toolview', key: 'image_gen' }, Row)
        yield ctx.slots.register({ name: 'tool.call.toolview', key: 'image_edit' }, Row)
      })
    }

    return { inject: ['slots', 'remote', 'locale'], apply }
  },
})
