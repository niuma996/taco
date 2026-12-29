/**
 * Side-effect entry import — a single import here triggers self-registration
 * of every toolViews/* into the registry. main.tsx imports this to guarantee
 * registration runs before App renders.
 *
 * A file may register a presentation, body, summary, or tone; see registry.ts.
 */
import "./agentAbortView";
import "./agentView";
import "./addToolsView";
import "./artifactView";
import "./askUserView";
import "./editView";
import "./planEnterView";
import "./planExitView";
import "./readView";
import "./searchView";
import "./shellView";
import "./skillView";
import "./taskView";
import "./writeView";
