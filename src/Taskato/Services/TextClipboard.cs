using System.Runtime.InteropServices;
using Clipboard = System.Windows.Clipboard;

namespace Taskato.Services
{
    public static class TextClipboard
    {
        private const int ClipboardCannotOpen = unchecked((int)0x800401D0);
        public const string BusyMessage = "剪贴板正被占用，请稍后再点“复制总结”。";

        public static async Task<bool> TryCopyAsync(
            string text,
            Action<string>? setText = null,
            Action? flush = null)
        {
            setText ??= value => Clipboard.SetDataObject(
                new System.Windows.DataObject(System.Windows.DataFormats.UnicodeText, value), copy: false);
            // 剪贴板工具可能在内容变化后立即读取。刷新失败时只重试刷新，避免重复发布同一份文本。
            return await TryWhenAvailableAsync(() => setText(text)) &&
                   await TryWhenAvailableAsync(flush ?? Clipboard.Flush);
        }

        private static async Task<bool> TryWhenAvailableAsync(Action operation)
        {
            for (var attempt = 1; ; attempt++)
            {
                try
                {
                    operation();
                    return true;
                }
                catch (COMException exception) when (exception.HResult == ClipboardCannotOpen)
                {
                    if (attempt == 5) return false;
                    await Task.Delay(50 * attempt);
                }
            }
        }
    }
}
