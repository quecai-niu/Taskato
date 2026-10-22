using System.IO;
using System.IO.Pipes;
using System.Text.Json;
using Taskato.Services.WebBridge;

namespace Taskato.Services.Automation;

public sealed class AutomationPipeServer : IDisposable
{
    private readonly NamedPipeServerStream _pipe;
    private readonly CancellationTokenSource _stop = new();
    private readonly Func<WebBridgeRequest, Task<WebBridgeResponse>> _process;
    public Task Completion { get; }

    public AutomationPipeServer(string dataDirectory, Func<WebBridgeRequest, Task<WebBridgeResponse>> process)
    {
        _process = process;
        _pipe = new NamedPipeServerStream(AutomationProtocol.PipeName(dataDirectory), PipeDirection.InOut, 1,
            PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly | PipeOptions.FirstPipeInstance);
        Completion = RunAsync();
    }

    private async Task RunAsync()
    {
        while (!_stop.IsCancellationRequested)
        {
            try
            {
                await _pipe.WaitForConnectionAsync(_stop.Token);
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
                timeout.CancelAfter(TimeSpan.FromSeconds(30));
                WebBridgeResponse response;
                string id = "";
                try
                {
                    var json = await AutomationProtocol.ReadAsync(_pipe, timeout.Token);
                    var request = JsonSerializer.Deserialize<WebBridgeRequest>(json, AutomationProtocol.Json);
                    id = request?.Id ?? "";
                    if (request is null || !WebBridgeService.IsAutomationMethod(request.Method))
                        response = WebBridgeResponse.Failure(id, "method_not_found", "CLI 仅允许任务管理命令。");
                    else
                        response = await _process(request);
                }
                catch (JsonException)
                { response = WebBridgeResponse.Failure(id, "invalid_json", "请求 JSON 无法解析。"); }
                catch (InvalidDataException exception)
                { response = WebBridgeResponse.Failure(id, "invalid_request", exception.Message); }
                var result = JsonSerializer.Serialize(response, AutomationProtocol.Json);
                if (System.Text.Encoding.UTF8.GetByteCount(result) > AutomationProtocol.MaximumMessageBytes)
                    result = JsonSerializer.Serialize(WebBridgeResponse.Failure(id, "response_too_large", "响应超过 1 MiB，请减小 limit 分页查询。"), AutomationProtocol.Json);
                await AutomationProtocol.WriteAsync(_pipe, result, timeout.Token);
            }
            catch (OperationCanceledException) { }
            catch (ObjectDisposedException) when (_stop.IsCancellationRequested) { }
            catch (IOException) { /* 客户端提前断开，不重试已经执行的命令。 */ }
            catch (Exception exception) when (!_stop.IsCancellationRequested)
            { DiagnosticsService.Log("本机 CLI 通信失败", exception); }
            finally
            {
                if (!_stop.IsCancellationRequested && _pipe.IsConnected) _pipe.Disconnect();
            }
        }
    }

    public void Dispose()
    {
        _stop.Cancel();
        _pipe.Dispose();
    }
}
