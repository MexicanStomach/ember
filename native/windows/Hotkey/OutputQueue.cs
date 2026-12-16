using System.IO;
using System.Collections.Concurrent;

// JSON lines leave the helper through one writer thread, so the keyboard hook callback never
// blocks on a full stdout pipe (Windows removes a low-level hook that answers too slowly).
internal static class OutputQueue
{
    static readonly BlockingCollection<string> Lines = new(new ConcurrentQueue<string>());
    static readonly Thread Writer = new(Drain) { IsBackground = true, Name = "Ember stdout writer" };

    static OutputQueue() { Writer.Start(); }

    internal static void Enqueue(string json)
    {
        try { Lines.Add(json); } catch (InvalidOperationException) { } // Already completed at shutdown.
    }

    static void Drain()
    {
        foreach (var line in Lines.GetConsumingEnumerable()) {
            try { Console.Out.WriteLine(line); Console.Out.Flush(); }
            catch (IOException) { } // Ember closed the pipe; keep draining so producers never block.
            catch (ObjectDisposedException) { }
        }
    }

    // Writes what is still queued before the process exits.
    internal static void Complete(int timeoutMs = 2000)
    {
        Lines.CompleteAdding();
        Writer.Join(timeoutMs);
    }
}
