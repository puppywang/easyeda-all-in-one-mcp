import app.freerouting.Freerouting;
import app.freerouting.autoroute.BatchAutorouter;
import app.freerouting.board.ItemIdentificationNumberGenerator;
import app.freerouting.core.RoutingJob;
import app.freerouting.core.StoppableThread;
import app.freerouting.core.scoring.BoardStatistics;
import app.freerouting.interactive.HeadlessBoardManager;
import app.freerouting.settings.GlobalSettings;
import app.freerouting.settings.RouterSettings;
import java.io.File;
import java.io.FileOutputStream;
import java.util.Locale;

public class RunFreerouting {
  public static void main(String[] args) throws Exception {
    if (args.length < 2) {
      System.err.println("Usage: RunFreerouting <in.dsn> <out.ses> [maxPasses] [maxThreads]");
      System.exit(2);
    }
    String dsnPath = args[0];
    String sesPath = args[1];
    int maxPasses = args.length >= 3 ? Integer.parseInt(args[2]) : 25;
    int maxThreads = args.length >= 4 ? Integer.parseInt(args[3]) : 1;

    Freerouting.globalSettings = new GlobalSettings();
    Freerouting.globalSettings.guiSettings.isEnabled = false;

    RoutingJob job = new RoutingJob();
    job.setInput(dsnPath);

    HeadlessBoardManager hbm = new HeadlessBoardManager(Locale.ENGLISH, job);
    hbm.loadFromSpecctraDsn(job.input.getData(), null, new ItemIdentificationNumberGenerator());
    job.board = hbm.get_routing_board();
    if (job.board == null) {
      System.err.println("Failed to load DSN: " + dsnPath);
      System.exit(1);
    }

    int layers = job.board.get_layer_count();
    RouterSettings rs = new RouterSettings(layers);
    rs.maxPasses = maxPasses;
    rs.maxThreads = maxThreads;
    rs.optimizer.enabled = false;
    // EasyEDA Pro exports (resolution mil 1000) so total trace length is ~5e6 DSN units.
    // Keep native fast 1.0/2.0 MazeSearch costs while scaling unrouted/clearance penalties
    // so 0-unrouted passes always outscore incomplete passes.
    rs.scoring.defaultPreferredDirectionTraceCost = 1.0;
    rs.scoring.defaultUndesiredDirectionTraceCost = 2.0;
    rs.scoring.unroutedNetPenalty = 50_000_000.0f;
    rs.scoring.clearanceViolationPenalty = 10_000_000.0f;
    rs.setLayerCount(layers);
    job.routerSettings = rs;

    job.thread = new StoppableThread() {
      @Override
      protected void thread_action() {}
    };

    BatchAutorouter router = new BatchAutorouter(job);
    router.runBatchLoop();

    // Serialize the final job.board updated after BatchAutorouter.runBatchLoop() exits.
    hbm.replaceRoutingBoard(job.board);
    File outFile = new File(sesPath);
    if (outFile.getParentFile() != null) outFile.getParentFile().mkdirs();
    String designName = job.input.getFilenameWithoutExtension();
    try (FileOutputStream fos = new FileOutputStream(outFile)) {
      boolean ok = hbm.saveAsSpecctraSessionSes(fos, designName);
      if (!ok) {
        System.err.println("Failed to write SES: " + sesPath);
        System.exit(1);
      }
    }

    BoardStatistics stats = new BoardStatistics(job.board);
    System.out.println("\n" + stats.toString());
    System.exit(0);
  }
}
