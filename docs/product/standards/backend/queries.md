## Database query best practices

- **Prevent SQL Injection**: Always use parameterized queries or ORM methods; never interpolate user input into SQL strings
- **Avoid N+1 Queries**: Use eager loading or joins to fetch related data in a single query instead of multiple queries
- **Select Only Needed Data**: Request only the columns you need rather than using SELECT * for better performance
- **Index Strategic Columns**: Index columns used in WHERE, JOIN, and ORDER BY clauses for query optimization
- **Use Transactions for Related Changes**: Wrap related database operations in transactions to maintain data consistency
- **Set Query Timeouts**: Implement timeouts to prevent runaway queries from impacting system performance
- **Cache Expensive Queries**: Cache results of complex or frequently-run queries when appropriate

## MasarX list and policy rules

- **Compare the organization first**: in a row policy, `organization_id = (SELECT public.current_user_org_id())` comes before any permission function that takes row values. Otherwise the function runs for every other tenant's rows, and each list slows down as the platform grows.
- **Session checks run once**: write `(SELECT public.user_has_capability_v1('x.read'))` in policies and views. A bare call runs again for every row.
- **Directory views compute per row**: write counts, totals and labels as `LEFT JOIN LATERAL (SELECT count(*) ... ) x ON true`. PostgreSQL drops an unused one, so counting and choosing the page stay cheap. A joined `GROUP BY` over a whole table does not.
