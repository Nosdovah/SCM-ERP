import { Component } from 'react';

/**
 * Page-level error boundary.
 *
 * QA Round 4 HIGH-3: a single page-level exception (Settings calling the
 * Supabase SDK when VITE_SUPABASE_* is unset) unmounted the whole tree and left
 * the user with a blank white screen — every other module became unreachable.
 * Wrapping the routed page keeps the shell (sidebar/topnav) alive and shows a
 * recoverable error card instead.
 */
class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error(`[ErrorBoundary:${this.props.label || 'page'}]`, error, info?.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="p-6">
        <div className="max-w-2xl mx-auto bg-white border border-red-200 rounded-xl p-6 shadow-sm">
          <h2 className="text-lg font-bold text-red-700 mb-2">
            Halaman gagal dimuat
          </h2>
          <p className="text-sm text-gray-600 mb-4">
            Modul <span className="font-semibold">{this.props.label || 'ini'}</span> mengalami error.
            Modul lain tetap dapat diakses dari menu samping.
          </p>
          <pre className="text-xs bg-gray-50 border border-gray-200 rounded p-3 overflow-auto max-h-48 text-red-600 mb-4">
            {String(error?.message || error)}
          </pre>
          <div className="flex gap-2">
            <button
              onClick={() => this.setState({ error: null })}
              className="px-4 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700"
            >
              Coba lagi
            </button>
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 text-sm font-semibold text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200"
            >
              Reload halaman
            </button>
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
