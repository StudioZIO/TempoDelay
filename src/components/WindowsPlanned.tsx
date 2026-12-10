/* "Download for Windows", beside every "Download for macOS" button. There is
   no Windows installer for Tempo Delay yet, so the button is greyed out and
   inert, with its planned year directly under it (owner's call, 10 December
   2026). */
export const WindowsPlanned = () => (
  <span className="win-planned">
    <span className="btn btn-disabled" aria-disabled="true">
      Download for Windows
    </span>
    <span className="win-planned-note">Planned for 2027</span>
  </span>
);
