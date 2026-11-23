import { Component, type ErrorInfo, type ReactNode } from 'react'
import { reportError } from '../lib/telemetry'

interface Props {
  name: string
  children: ReactNode
}

interface State {
  error: Error | null
}

/** 页面级错误边界：单个页面崩溃不影响整个应用，并上报异常监控 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    reportError('react-render', error, { boundary: this.props.name, componentStack: info.componentStack ?? '' })
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div className="error-fallback" role="alert">
        <h2>页面出错了</h2>
        <p>「{this.props.name}」渲染时发生异常，已自动上报到异常监控。</p>
        <pre>{error.message}</pre>
        <div className="row gap">
          <button className="btn primary" onClick={() => this.setState({ error: null })}>
            重试
          </button>
          <button className="btn" onClick={() => location.reload()}>
            重新加载页面
          </button>
        </div>
      </div>
    )
  }
}
