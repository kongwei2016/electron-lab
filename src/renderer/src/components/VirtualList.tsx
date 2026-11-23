/**
 * 定高虚拟列表：只渲染可视区域 + overscan 行，上万条目录项也能保持流畅滚动与低内存。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'

export function VirtualList<T>({
  items,
  rowHeight,
  overscan = 6,
  getKey,
  renderRow,
  className
}: {
  items: readonly T[]
  rowHeight: number
  overscan?: number
  getKey: (item: T) => string
  renderRow: (item: T, index: number) => ReactNode
  className?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(600)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeight(el.clientHeight))
    ro.observe(el)
    setHeight(el.clientHeight)
    return () => ro.disconnect()
  }, [])

  // 数据源切换（如进入新目录）时回到顶部
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = 0
    setScrollTop(0)
  }, [items])

  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)
  const end = Math.min(items.length, Math.ceil((scrollTop + height) / rowHeight) + overscan)

  return (
    <div
      ref={ref}
      className={className}
      style={{ overflowY: 'auto', position: 'relative' }}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div style={{ height: items.length * rowHeight, position: 'relative' }}>
        {items.slice(start, end).map((item, i) => (
          <div
            key={getKey(item)}
            style={{ position: 'absolute', top: (start + i) * rowHeight, left: 0, right: 0, height: rowHeight }}
          >
            {renderRow(item, start + i)}
          </div>
        ))}
      </div>
    </div>
  )
}
