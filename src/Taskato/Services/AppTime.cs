using System.Text.Json;
using System.Text.Json.Serialization;

namespace Taskato.Services
{
    /// <summary>应用使用固定 UTC 偏移；已有数据库时间仍按原来的系统本地时间读写。</summary>
    public static class AppTime
    {
        public const int DefaultOffsetMinutes = 480;
        private static int _offsetMinutes = DefaultOffsetMinutes;

        public static int OffsetMinutes
        {
            get => _offsetMinutes;
            set => _offsetMinutes = IsValidOffset(value)
                ? value
                : throw new ArgumentOutOfRangeException(nameof(value));
        }

        public static bool IsValidOffset(int value) => value is >= -720 and <= 840 && value % 15 == 0;
        public static TimeSpan Offset => TimeSpan.FromMinutes(OffsetMinutes);
        public static DateTime Now => DateTimeOffset.UtcNow.ToOffset(Offset).DateTime;
        public static DateTime Today => Now.Date;
        public static DateTimeOffset AtOffset(DateTime wallTime) =>
            new(DateTime.SpecifyKind(wallTime, DateTimeKind.Unspecified), Offset);
        public static DateTime ToStorage(DateTime wallTime) => AtOffset(wallTime).LocalDateTime;
        public static DateTimeOffset FromStorage(DateTime storedTime) =>
            new DateTimeOffset(storedTime).ToOffset(Offset);
    }

    /// <summary>为旧数据库的无偏移时间补上明确偏移，避免 WebView 再次按电脑时区解释。</summary>
    public sealed class AppDateTimeJsonConverter : JsonConverter<DateTime>
    {
        public override DateTime Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) =>
            reader.GetDateTimeOffset().LocalDateTime;

        public override void Write(Utf8JsonWriter writer, DateTime value, JsonSerializerOptions options) =>
            writer.WriteStringValue(AppTime.FromStorage(value));
    }
}
