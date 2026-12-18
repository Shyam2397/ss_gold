import { useRef } from "react";

// Settings navigation: a vertical side rail on desktop, a horizontally
// scrollable strip on small screens so labels never wrap or clip.
const SettingsTabs = ({ tabs, activeTab, onSelect }) => {
  const listRef = useRef(null);

  // Move DOM focus onto the tab a keyboard user just navigated to, so the
  // roving tabIndex and the visual selection stay in sync.
  const focusTab = (id) => {
    const nodes = listRef.current?.querySelectorAll('[role="tab"]');
    if (!nodes) return;
    const idx = tabs.findIndex((t) => t.id === id);
    if (idx >= 0) nodes[idx]?.focus();
  };

  const handleKeyDown = (e) => {
    const idx = tabs.findIndex((t) => t.id === activeTab);
    let nextId = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextId = tabs[(idx + 1) % tabs.length].id;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextId = tabs[(idx - 1 + tabs.length) % tabs.length].id;
    } else if (e.key === "Home") {
      nextId = tabs[0].id;
    } else if (e.key === "End") {
      nextId = tabs[tabs.length - 1].id;
    }
    if (nextId) {
      e.preventDefault();
      onSelect(nextId);
      focusTab(nextId);
    }
  };

  return (
    <aside className="w-full flex-shrink-0 lg:w-56 xl:w-60">
      <div
        ref={listRef}
        role="tablist"
        aria-label="Settings sections"
        aria-orientation="vertical"
        onKeyDown={handleKeyDown}
        className="flex gap-2 overflow-x-auto rounded-2xl border border-amber-100 bg-amber-50/60 p-2 shadow-sm lg:flex-col lg:overflow-visible"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-controls={`${tab.id}-settings-panel`}
              tabIndex={isActive ? 0 : -1}
              onClick={() => onSelect(tab.id)}
              className={`group flex min-w-0 flex-1 items-center gap-3.5 whitespace-nowrap rounded-xl px-4 py-2.5 text-left transition-all duration-200 lg:flex-none lg:py-3.5 ${
                isActive
                  ? "bg-gradient-to-r from-amber-600 to-yellow-500 text-white shadow-md shadow-amber-200"
                  : "text-amber-700 hover:bg-amber-100 hover:text-amber-900"
              }`}
            >
              <Icon
                className={`h-5 w-5 flex-shrink-0 transition-transform duration-200 ${
                  isActive ? "scale-110" : "group-hover:scale-110"
                }`}
              />
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold">{tab.label}</span>
                <span
                  className={`hidden truncate text-xs lg:block ${
                    isActive ? "text-amber-100" : "text-amber-500"
                  }`}
                >
                  {tab.description}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </aside>
  );
};

export default SettingsTabs;
